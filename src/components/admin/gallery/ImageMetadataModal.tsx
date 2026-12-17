'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import {
  Combobox,
  ComboboxInput,
  ComboboxButton,
  ComboboxOptions,
  ComboboxOption,
} from '@headlessui/react'
import {
  XMarkIcon,
  CheckIcon,
  ChevronUpDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
} from '@heroicons/react/24/outline'
import { api } from '@/lib/trpc/client'
import { useNotification } from '../NotificationProvider'
import type {
  GalleryImageWithSpeakers,
  SpeakerReference,
} from '@/lib/gallery/types'
import { sanityImage, speakerImageUrl } from '@/lib/sanity/client'
import { ImageHotspotEditor } from './ImageHotspotEditor'
import { Input } from '@/components/Form'
import { AdminButton } from '@/components/admin/AdminButton'
import {
  extractDateFromISO,
  extractTimeFromISO,
  updateDateInISO,
  updateTimeInISO,
} from '@/lib/time'
import { ModalShell } from '@/components/ModalShell'
import { UNFILED_LABEL, VISIBILITY_LABEL } from './albums'

interface ImageMetadataModalProps {
  image?: GalleryImageWithSpeakers
  images?: GalleryImageWithSpeakers[]
  isOpen: boolean
  onClose: () => void
  onUpdate: (image?: GalleryImageWithSpeakers, advance?: boolean) => void
  onNavigate?: (direction: 'prev' | 'next') => void
  hasPrev?: boolean
  hasNext?: boolean
  recentSpeakers?: SpeakerReference[]
  onRecentSpeaker?: (speaker: SpeakerReference) => void
}

export function ImageMetadataModal({
  image,
  images,
  isOpen,
  onClose,
  onUpdate,
  onNavigate,
  hasPrev = false,
  hasNext = false,
  recentSpeakers = [],
  onRecentSpeaker,
}: ImageMetadataModalProps) {
  const isBulkMode = !!images && images.length > 1
  const singleImage =
    image || (images && images.length === 1 ? images[0] : null)
  const { showNotification } = useNotification()
  const [formData, setFormData] = useState({
    photographer: singleImage?.photographer || '',
    date: singleImage?.date || '',
    location: singleImage?.location || '',
    imageAlt: singleImage?.imageAlt || '',
    featured: singleImage?.featured || false,
  })
  const [selectedSpeakers, setSelectedSpeakers] = useState(
    singleImage?.speakers || [],
  )
  const [speakerQuery, setSpeakerQuery] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [notifySpeakers, setNotifySpeakers] = useState(true)
  const advanceAfterSaveRef = useRef(false)
  const [hotspot, setHotspot] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(singleImage?.image?.hotspot || null)
  const [crop, setCrop] = useState<{
    top: number
    bottom: number
    left: number
    right: number
  } | null>(singleImage?.image?.crop || null)
  const speakerInputRef = useRef<HTMLInputElement>(null)
  const formRef = useRef<HTMLFormElement>(null)

  // Prefetch the conference speaker corpus once when the modal opens and
  // filter client-side — zero per-keystroke Sanity round-trips.
  const { data: allSpeakers } = api.speaker.admin.search.useQuery(
    { query: '', includeFeatured: true },
    {
      enabled: isOpen,
      staleTime: 5 * 60 * 1000,
    },
  )

  const updateMutation = api.gallery.admin.update.useMutation()
  const tagBulkMutation = api.gallery.admin.tagBulk.useMutation()

  useEffect(() => {
    if (!isOpen) return
    if (singleImage) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Initialize form from image metadata
      setFormData({
        photographer: singleImage.photographer,
        date: singleImage.date,
        location: singleImage.location,
        imageAlt: singleImage.imageAlt || '',
        featured: singleImage.featured,
      })
      setSelectedSpeakers(singleImage.speakers || [])
      setHotspot(singleImage.image?.hotspot || null)
      setCrop(singleImage.image?.crop || null)
    } else {
      // Reset form for bulk mode
      setFormData({
        photographer: '',
        date: '',
        location: '',
        imageAlt: '',
        featured: false,
      })
      setSelectedSpeakers([])
      setHotspot(null)
      setCrop(null)
    }
    setSpeakerQuery('')
    setNotifySpeakers(true)
  }, [singleImage, isOpen, isBulkMode])

  useEffect(() => {
    if (isOpen) {
      setTimeout(() => {
        speakerInputRef.current?.focus()
      }, 100)
    }
  }, [isOpen])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        if (!isSubmitting) {
          // Scope the submit to THIS modal's form via a ref — a document-wide
          // querySelector('form') would submit the first form on the page.
          formRef.current?.requestSubmit()
        }
      }
    }

    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown)
      return () => window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, isSubmitting])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsSubmitting(true)
    const shouldAdvance = advanceAfterSaveRef.current
    advanceAfterSaveRef.current = false

    if (isBulkMode && images) {
      tagBulkMutation.mutate(
        {
          ids: images.map((img) => img._id),
          speakers: selectedSpeakers.map((s) => s._id),
          notifySpeakers,
          photographer: formData.photographer || undefined,
          location: formData.location || undefined,
        },
        {
          onSuccess: ({ updated, blockedSpeakers }) => {
            showNotification({
              title: `Updated ${updated} image${updated !== 1 ? 's' : ''}`,
              message:
                blockedSpeakers > 0
                  ? `${blockedSpeakers} speaker tag(s) skipped due to opt-out`
                  : undefined,
              type: blockedSpeakers > 0 ? 'warning' : 'success',
            })
            onUpdate()
          },
          onError: (error) => {
            showNotification({
              title: error.message || 'Failed to update images',
              type: 'error',
            })
          },
          onSettled: () => setIsSubmitting(false),
        },
      )
    } else if (singleImage) {
      updateMutation.mutate(
        {
          id: singleImage._id,
          ...formData,
          speakers: selectedSpeakers.map((s) => s._id),
          notifySpeakers,
          hotspot: hotspot || undefined,
          crop: crop || undefined,
        },
        {
          onSuccess: (updatedImage: GalleryImageWithSpeakers) => {
            showNotification({
              title: 'Image updated successfully',
              type: 'success',
            })
            onUpdate(updatedImage, shouldAdvance)
          },
          onError: (error) => {
            showNotification({
              title: error.message || 'Failed to update image',
              type: 'error',
            })
          },
          onSettled: () => setIsSubmitting(false),
        },
      )
    }
  }

  const removeSpeaker = (speakerId: string) => {
    setSelectedSpeakers((prev) => prev.filter((s) => s._id !== speakerId))
  }

  const addSpeaker = (speaker: {
    _id: string
    name: string
    slug?: string
    image?: string
  }) => {
    const normalized: SpeakerReference = {
      ...speaker,
      slug: speaker.slug || '',
    }
    if (!selectedSpeakers.find((s) => s._id === speaker._id)) {
      setSelectedSpeakers((prev) => [...prev, normalized])
    }
    onRecentSpeaker?.(normalized)
    setSpeakerQuery('')
  }

  const filteredSpeakers = useMemo(() => {
    if (!allSpeakers) return []
    const q = speakerQuery.trim().toLowerCase()
    return allSpeakers.filter((speaker) => {
      if (selectedSpeakers.some((s) => s._id === speaker._id)) return false
      if (!q) return true
      return (
        speaker.name?.toLowerCase().includes(q) ||
        speaker.title?.toLowerCase().includes(q)
      )
    })
  }, [allSpeakers, selectedSpeakers, speakerQuery])

  const availableRecentSpeakers = useMemo(
    () =>
      recentSpeakers.filter(
        (s) => !selectedSpeakers.some((sel) => sel._id === s._id),
      ),
    [recentSpeakers, selectedSpeakers],
  )

  // Snapshot the pristine metadata (mirrors the reset effect above) so the
  // dirty-close guard only arms after a real edit.
  const initialSnapshot = useMemo(
    () =>
      JSON.stringify({
        formData: {
          photographer: singleImage?.photographer || '',
          date: singleImage?.date || '',
          location: singleImage?.location || '',
          imageAlt: singleImage?.imageAlt || '',
          featured: singleImage?.featured || false,
        },
        speakers: (singleImage?.speakers || []).map((s) => s._id),
        hotspot: singleImage?.image?.hotspot || null,
        crop: singleImage?.image?.crop || null,
      }),
    [singleImage],
  )

  const isDirty =
    JSON.stringify({
      formData,
      speakers: selectedSpeakers.map((s) => s._id),
      hotspot,
      crop,
    }) !== initialSnapshot

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      size="2xl"
      title={
        isBulkMode
          ? `Bulk Update ${images!.length} Images`
          : 'Edit Image Metadata'
      }
      confirmOnDirtyClose
      isDirty={isDirty && !isSubmitting}
    >
      {isBulkMode && (
        <div className="mt-4 space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Input
                name="bulk-photographer"
                label="Photographer (optional)"
                value={formData.photographer}
                setValue={(val) =>
                  setFormData((prev) => ({
                    ...prev,
                    photographer: val,
                  }))
                }
                placeholder="Leave empty to keep existing"
              />
            </div>

            <div>
              <Input
                name="bulk-location"
                label="Location (optional)"
                value={formData.location}
                setValue={(val) =>
                  setFormData((prev) => ({
                    ...prev,
                    location: val,
                  }))
                }
                placeholder="Leave empty to keep existing"
              />
            </div>
          </div>
        </div>
      )}

      <form ref={formRef} onSubmit={handleSubmit} className="mt-4 space-y-4">
        <div className="space-y-4">
          {!isBulkMode && singleImage?.image && (
            <ImageHotspotEditor
              imageUrl={sanityImage(singleImage.image)
                .width(1200)
                .quality(85)
                .auto('format')
                .url()}
              imageAlt={formData.imageAlt}
              hotspot={hotspot}
              onChange={(newHotspot) => setHotspot(newHotspot)}
            />
          )}

          {!isBulkMode && singleImage && (
            <p className="text-sm text-gray-700 dark:text-gray-300">
              <span className="font-medium text-gray-900 dark:text-white">
                Album:
              </span>{' '}
              {singleImage.folder
                ? `${singleImage.folder.name} (${VISIBILITY_LABEL[singleImage.folder.visibility]})`
                : singleImage.hasFolder
                  ? 'Album not found (not public)'
                  : UNFILED_LABEL}{' '}
              <span className="text-gray-500 dark:text-gray-400">
                · Change it with &quot;Move to album…&quot;
              </span>
            </p>
          )}

          {!isBulkMode && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Input
                  name="photographer"
                  label="Photographer"
                  value={formData.photographer}
                  setValue={(val) =>
                    setFormData((prev) => ({
                      ...prev,
                      photographer: val,
                    }))
                  }
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="modal-date"
                    className="block text-sm/6 font-medium text-gray-900 dark:text-white"
                  >
                    Date
                  </label>
                  <div className="mt-2">
                    <input
                      type="date"
                      id="modal-date"
                      value={extractDateFromISO(formData.date)}
                      onChange={(e) => {
                        const newDate = e.target.value
                          ? updateDateInISO(formData.date, e.target.value)
                          : formData.date
                        setFormData((prev) => ({
                          ...prev,
                          date: newDate,
                        }))
                      }}
                      className="block h-9 w-full rounded-md border-0 bg-white px-3 text-sm text-gray-900 ring-1 ring-gray-300 ring-inset placeholder:text-gray-400 focus:ring-2 focus:ring-indigo-600 focus:ring-inset dark:bg-white/5 dark:text-white dark:scheme-dark dark:ring-white/10 dark:placeholder:text-gray-500 dark:focus:ring-indigo-500"
                      required
                    />
                  </div>
                </div>
                <div>
                  <label
                    htmlFor="modal-time"
                    className="block text-sm/6 font-medium text-gray-900 dark:text-white"
                  >
                    Time
                  </label>
                  <div className="mt-2">
                    <input
                      type="time"
                      id="modal-time"
                      value={extractTimeFromISO(formData.date)}
                      onChange={(e) => {
                        const timeValue = e.target.value || '00:00'
                        setFormData((prev) => ({
                          ...prev,
                          date: updateTimeInISO(formData.date, timeValue),
                        }))
                      }}
                      className="block h-9 w-full rounded-md border-0 bg-white px-3 text-sm text-gray-900 ring-1 ring-gray-300 ring-inset placeholder:text-gray-400 focus:ring-2 focus:ring-indigo-600 focus:ring-inset dark:bg-white/5 dark:text-white dark:scheme-dark dark:ring-white/10 dark:placeholder:text-gray-500 dark:focus:ring-indigo-500"
                      required
                    />
                  </div>
                </div>
              </div>

              <div>
                <Input
                  name="location"
                  label="Location"
                  value={formData.location}
                  setValue={(val) =>
                    setFormData((prev) => ({
                      ...prev,
                      location: val,
                    }))
                  }
                  required
                />
              </div>

              <div>
                <Input
                  name="imageAlt"
                  label="Alt Text"
                  value={formData.imageAlt}
                  setValue={(val) =>
                    setFormData((prev) => ({
                      ...prev,
                      imageAlt: val,
                    }))
                  }
                  placeholder="Description for accessibility"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-sm/6 font-medium text-gray-900 dark:text-white">
              {isBulkMode ? 'Add Speakers' : 'Tag Speakers'}
            </label>
            <div className="mt-2">
              <Combobox
                value={null}
                onChange={(value) => value && addSpeaker(value)}
              >
                <div className="relative">
                  <ComboboxInput
                    ref={speakerInputRef}
                    className="h-9 w-full rounded-md border-0 bg-white pr-10 pl-3 text-sm text-gray-900 ring-1 ring-gray-300 ring-inset placeholder:text-gray-400 focus:ring-2 focus:ring-indigo-600 focus:ring-inset dark:bg-white/5 dark:text-white dark:ring-white/10 dark:placeholder:text-gray-500 dark:focus:ring-indigo-500"
                    displayValue={() => ''}
                    onChange={(event) => setSpeakerQuery(event.target.value)}
                    placeholder="Search for speakers..."
                    value={speakerQuery}
                  />
                  <ComboboxButton className="absolute inset-y-0 right-0 flex items-center rounded-r-md px-2 focus:outline-none">
                    <ChevronUpDownIcon
                      className="h-5 w-5 text-gray-400 dark:text-gray-500"
                      aria-hidden="true"
                    />
                  </ComboboxButton>
                  {filteredSpeakers.length > 0 && (
                    <ComboboxOptions className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-white py-1 text-base shadow-lg ring-1 ring-black/5 focus:outline-none sm:text-sm dark:bg-gray-800 dark:ring-gray-700/5">
                      {filteredSpeakers.map((speaker) => (
                        <ComboboxOption
                          key={speaker._id}
                          value={speaker}
                          className={({ active }) =>
                            `relative cursor-default py-2 pr-4 pl-3 select-none ${
                              active
                                ? 'bg-indigo-600 text-white'
                                : 'text-gray-900 dark:text-white'
                            }`
                          }
                        >
                          {({ selected, active }) => (
                            <div className="flex items-center gap-3">
                              {speaker.image ? (
                                <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                                  <img
                                    src={speakerImageUrl(speaker.image, {
                                      width: 64,
                                      height: 64,
                                    })}
                                    alt={speaker.name}
                                    className="h-full w-full object-cover"
                                  />
                                </div>
                              ) : (
                                <div
                                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${active ? 'bg-indigo-700' : 'bg-gray-200 dark:bg-gray-700'}`}
                                >
                                  <span
                                    className={`text-xs font-medium ${active ? 'text-white' : 'text-gray-600 dark:text-gray-300'}`}
                                  >
                                    {speaker.name.charAt(0).toUpperCase()}
                                  </span>
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`block truncate ${selected ? 'font-medium' : 'font-normal'}`}
                                  >
                                    {speaker.name}
                                  </span>
                                  {speaker.isOrganizer && (
                                    <span
                                      className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${active ? 'bg-indigo-700 text-indigo-100' : 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-400'}`}
                                    >
                                      Organizer
                                    </span>
                                  )}
                                </div>
                                {speaker.title && (
                                  <span
                                    className={`block truncate text-xs ${active ? 'text-indigo-100' : 'text-gray-500 dark:text-gray-400'}`}
                                  >
                                    {speaker.title}
                                  </span>
                                )}
                              </div>
                              {selected && (
                                <CheckIcon
                                  className={`h-5 w-5 shrink-0 ${active ? 'text-white' : 'text-indigo-600 dark:text-indigo-400'}`}
                                />
                              )}
                            </div>
                          )}
                        </ComboboxOption>
                      ))}
                    </ComboboxOptions>
                  )}
                </div>
              </Combobox>

              {availableRecentSpeakers.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    Recent:
                  </span>
                  {availableRecentSpeakers.map((speaker) => (
                    <button
                      key={speaker._id}
                      type="button"
                      onClick={() => addSpeaker(speaker)}
                      className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-white/10 dark:text-gray-200 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-300"
                    >
                      <PlusIcon className="size-3" aria-hidden="true" />
                      {speaker.name}
                    </button>
                  ))}
                </div>
              )}

              {selectedSpeakers.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {selectedSpeakers.map((speaker) => (
                    <span
                      key={speaker._id}
                      className="inline-flex items-center gap-x-2 rounded-full bg-indigo-100 py-1 pr-2 pl-1 text-xs font-medium text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-400"
                    >
                      {speaker.image ? (
                        <div className="relative h-5 w-5 shrink-0 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                          <img
                            src={speakerImageUrl(speaker.image, {
                              width: 40,
                              height: 40,
                            })}
                            alt={speaker.name}
                            className="h-full w-full object-cover"
                          />
                        </div>
                      ) : (
                        <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-200 dark:bg-indigo-500/20">
                          <span className="text-[10px] font-medium text-indigo-700 dark:text-indigo-400">
                            {speaker.name.charAt(0).toUpperCase()}
                          </span>
                        </div>
                      )}
                      <span>{speaker.name}</span>
                      <button
                        type="button"
                        onClick={() => removeSpeaker(speaker._id)}
                        className="inline-flex h-4 w-4 items-center justify-center rounded-full hover:bg-indigo-200 dark:hover:bg-indigo-500/20"
                      >
                        <XMarkIcon className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {selectedSpeakers.length > 0 && (
              <div className="mt-3">
                <label className="flex cursor-pointer items-center">
                  <input
                    type="checkbox"
                    checked={notifySpeakers}
                    onChange={(e) => setNotifySpeakers(e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-600 dark:border-gray-600 dark:bg-gray-700 dark:text-indigo-500 dark:focus:ring-indigo-500"
                  />
                  <span className="ml-2 text-sm text-gray-700 dark:text-gray-300">
                    Send email notification to{' '}
                    {isBulkMode ? 'tagged' : 'newly tagged'} speakers
                  </span>
                </label>
                <p className="mt-1 ml-6 text-xs text-gray-500 dark:text-gray-400">
                  {isBulkMode
                    ? 'Speakers will receive one email notification for this batch'
                    : 'Speakers will receive an email letting them know they appear in this photo'}
                </p>
              </div>
            )}
          </div>

          {!isBulkMode && (
            <div>
              <label className="flex cursor-pointer items-center">
                <input
                  type="checkbox"
                  checked={formData.featured}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      featured: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-600 dark:border-gray-600 dark:bg-gray-700 dark:text-indigo-500 dark:focus:ring-indigo-500"
                />
                <span className="ml-2 text-sm text-gray-700 dark:text-gray-300">
                  Featured image
                </span>
              </label>
            </div>
          )}
        </div>

        <div className="flex flex-col-reverse gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            {!isBulkMode && onNavigate && (
              <>
                <AdminButton
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={!hasPrev || isSubmitting || isDirty}
                  onClick={() => onNavigate('prev')}
                  title={isDirty ? 'Save or discard changes first' : undefined}
                  aria-label="Previous image"
                >
                  <ChevronLeftIcon className="size-4" aria-hidden="true" />
                  Prev
                </AdminButton>
                <AdminButton
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={!hasNext || isSubmitting || isDirty}
                  onClick={() => onNavigate('next')}
                  title={isDirty ? 'Save or discard changes first' : undefined}
                  aria-label="Next image"
                >
                  Next
                  <ChevronRightIcon className="size-4" aria-hidden="true" />
                </AdminButton>
              </>
            )}
          </div>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <AdminButton
              type="button"
              variant="secondary"
              size="md"
              onClick={onClose}
              className="min-h-11 sm:min-h-0"
            >
              Cancel
            </AdminButton>
            {!isBulkMode && onNavigate && hasNext && (
              <AdminButton
                type="submit"
                variant="secondary"
                size="md"
                disabled={isSubmitting}
                onClick={() => {
                  advanceAfterSaveRef.current = true
                }}
                className="min-h-11 sm:min-h-0"
              >
                Save &amp; Next
              </AdminButton>
            )}
            <AdminButton
              type="submit"
              color="brand"
              size="md"
              disabled={
                isSubmitting ||
                (isBulkMode &&
                  selectedSpeakers.length === 0 &&
                  !formData.photographer &&
                  !formData.location)
              }
              onClick={() => {
                advanceAfterSaveRef.current = false
              }}
              className="min-h-11 sm:min-h-0"
            >
              {isSubmitting
                ? isBulkMode
                  ? 'Updating...'
                  : 'Saving...'
                : isBulkMode
                  ? 'Update Images'
                  : 'Save Changes'}
            </AdminButton>
          </div>
        </div>
      </form>
    </ModalShell>
  )
}
