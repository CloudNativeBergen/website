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
} from '@heroicons/react/24/outline'
import { api } from '@/lib/trpc/client'
import { useNotification } from '../NotificationProvider'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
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
  onUpdate: (image?: GalleryImageWithSpeakers) => void
}

export function ImageMetadataModal({
  image,
  images,
  isOpen,
  onClose,
  onUpdate,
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
  const [notifySpeakers, setNotifySpeakers] = useState(false)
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

  const { data: searchResults } = api.speaker.admin.search.useQuery(
    { query: speakerQuery, includeFeatured: true },
    {
      enabled: speakerQuery.length > 0,
    },
  )

  // No hook-level callbacks: bulk mode runs one mutateAsync per image and
  // reports once after all settle; single mode passes its own below.
  const updateMutation = api.gallery.admin.update.useMutation()

  useEffect(() => {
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
    setNotifySpeakers(true)
  }, [singleImage])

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

    if (isBulkMode && images) {
      const results = await Promise.allSettled(
        images.map((img) => {
          const existingSpeakerIds = img.speakers.map((s) => s._id)
          const newSpeakerIds = selectedSpeakers.map((s) => s._id)
          const mergedSpeakerIds = Array.from(
            new Set([...existingSpeakerIds, ...newSpeakerIds]),
          )

          // Build update object with only fields that have values
          const updateData: {
            id: string
            speakers: string[]
            notifySpeakers: boolean
            photographer?: string
            location?: string
          } = {
            id: img._id,
            speakers: mergedSpeakerIds,
            notifySpeakers,
          }

          // Add photographer and location if they have values (bulk update)
          if (formData.photographer) {
            updateData.photographer = formData.photographer
          }
          if (formData.location) {
            updateData.location = formData.location
          }

          return updateMutation.mutateAsync(updateData)
        }),
      )

      const successCount = results.filter(
        (r) => r.status === 'fulfilled',
      ).length
      const failCount = results.filter((r) => r.status === 'rejected').length

      setIsSubmitting(false)
      if (failCount === 0) {
        showNotification({
          title: `Successfully updated ${successCount} image${successCount !== 1 ? 's' : ''}`,
          type: 'success',
        })
        onUpdate()
      } else {
        showNotification({
          title: `Updated ${successCount} images, ${failCount} failed`,
          type: failCount === images.length ? 'error' : 'warning',
        })
        if (successCount > 0) {
          onUpdate()
        }
      }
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
            onUpdate(updatedImage)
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
    if (!selectedSpeakers.find((s) => s._id === speaker._id)) {
      setSelectedSpeakers((prev) => [
        ...prev,
        { ...speaker, slug: speaker.slug || '' },
      ])
    }
    setSpeakerQuery('')
  }

  const filteredSpeakers =
    searchResults?.filter(
      (speaker) => !selectedSpeakers.find((s) => s._id === speaker._id),
    ) || []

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
                    htmlFor="date"
                    className="block text-sm/6 font-medium text-gray-900 dark:text-white"
                  >
                    Date
                  </label>
                  <div className="mt-2">
                    <input
                      type="date"
                      id="date"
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
                      className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-gray-900 outline-1 -outline-offset-1 outline-gray-300 placeholder:text-gray-400 focus:outline-2 focus:-outline-offset-2 focus:outline-indigo-600 sm:text-sm/6 dark:bg-white/5 dark:text-white dark:scheme-dark dark:outline-white/10 dark:placeholder:text-gray-500 dark:focus:outline-indigo-500"
                      required
                    />
                  </div>
                </div>
                <div>
                  <label
                    htmlFor="time"
                    className="block text-sm/6 font-medium text-gray-900 dark:text-white"
                  >
                    Time
                  </label>
                  <div className="mt-2">
                    <input
                      type="time"
                      id="time"
                      value={extractTimeFromISO(formData.date)}
                      onChange={(e) => {
                        const timeValue = e.target.value || '00:00'
                        setFormData((prev) => ({
                          ...prev,
                          date: updateTimeInISO(formData.date, timeValue),
                        }))
                      }}
                      className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-gray-900 outline-1 -outline-offset-1 outline-gray-300 placeholder:text-gray-400 focus:outline-2 focus:-outline-offset-2 focus:outline-indigo-600 sm:text-sm/6 dark:bg-white/5 dark:text-white dark:scheme-dark dark:outline-white/10 dark:placeholder:text-gray-500 dark:focus:outline-indigo-500"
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
                    className="w-full rounded-md bg-white py-1.5 pr-10 pl-3 text-base text-gray-900 outline-1 -outline-offset-1 outline-gray-300 placeholder:text-gray-400 focus:outline-2 focus:-outline-offset-2 focus:outline-indigo-600 sm:text-sm/6 dark:bg-white/5 dark:text-white dark:outline-white/10 dark:placeholder:text-gray-500 dark:focus:outline-indigo-500"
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
                    ? 'Speakers will receive an email for each photo they are tagged in'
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

        <div className="flex flex-col-reverse gap-3 pt-6 sm:flex-row sm:justify-end">
          <AdminButton
            type="button"
            variant="secondary"
            size="md"
            onClick={onClose}
            className="min-h-11"
          >
            Cancel
          </AdminButton>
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
            className="min-h-11"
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
      </form>
    </ModalShell>
  )
}
