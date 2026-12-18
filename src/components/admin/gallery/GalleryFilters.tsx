'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { Combobox } from '@headlessui/react'
import {
  ChevronUpDownIcon,
  StarIcon,
  UserIcon,
  CameraIcon,
  MapPinIcon,
  CalendarIcon,
  XMarkIcon,
  TagIcon,
} from '@heroicons/react/24/outline'
import { api } from '@/lib/trpc/client'
import { useDebounce } from '@/hooks/useDebounce'
import { useSearchParams, useRouter, usePathname } from 'next/navigation'
import { AdminFilterBar } from '@/components/admin/AdminFilterBar'
import clsx from 'clsx'
import { EditionSelect } from './EditionSelect'
import type { GalleryEditions } from '@/lib/gallery/editions'
import { AlbumChips } from './AlbumChips'
import type { GalleryAlbum } from './albums'

export interface GalleryFilterValues {
  /** A previous edition's id (#1191); `undefined` is the current edition. */
  edition?: string
  featured?: boolean
  speakerId?: string
  untagged?: boolean
  dateFrom?: string
  dateTo?: string
  photographerSearch?: string
  locationSearch?: string
  /** `?album=`: an album id of the shown edition, or `'none'` = unfiled. */
  album?: string
}

interface GalleryFiltersProps {
  filters: GalleryFilterValues
  /**
   * Must be referentially STABLE (`useCallback`): the URL-sync effect depends
   * on it, and a new function per render re-applies the URL filters on every
   * render — a loop that also pins pagination to page 1.
   */
  onFiltersChange: (filters: GalleryFilterValues) => void
  /**
   * The editions the organizer may browse, as the server lists them (#1191).
   * Absent or single-edition: no edition control is shown.
   */
  editions?: GalleryEditions
  /** `gallery.folders.list` for the shown edition; no chip row without it. */
  albums?: { folders: GalleryAlbum[]; unfiledCount: number }
  /** Opens "Manage albums" (hidden when `readOnly`). */
  onManageAlbums?: () => void
  readOnly?: boolean
}

/** Whether any filter is set (`''` counts as unset). */
export const hasGalleryFilters = (values: GalleryFilterValues) =>
  Object.values(values).some((v) => v !== undefined && v !== '')

export function GalleryFilters({
  filters,
  onFiltersChange,
  editions,
  albums,
  onManageAlbums,
  readOnly,
}: GalleryFiltersProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const [speakerQuery, setSpeakerQuery] = useState('')
  const [selectedSpeaker, setSelectedSpeaker] = useState<{
    _id: string
    name: string
  } | null>(null)
  const [localDateFrom, setLocalDateFrom] = useState(filters.dateFrom || '')
  const [localDateTo, setLocalDateTo] = useState(filters.dateTo || '')
  const [localPhotographer, setLocalPhotographer] = useState(
    filters.photographerSearch || '',
  )
  const [localLocation, setLocalLocation] = useState(
    filters.locationSearch || '',
  )
  // What the page currently applies, readable from the URL-sync effect without
  // re-running it on every filter change.
  const appliedFilters = useRef(filters)
  useEffect(() => {
    appliedFilters.current = filters
  })
  const debouncedQuery = useDebounce(speakerQuery, 300)
  const debouncedPhotographer = useDebounce(localPhotographer, 500)
  const debouncedLocation = useDebounce(localLocation, 500)

  useEffect(() => {
    const edition = searchParams.get('edition')
    const featured = searchParams.get('featured')
    const speakerId = searchParams.get('speakerId')
    const untagged = searchParams.get('untagged')
    const dateFrom = searchParams.get('dateFrom')
    const dateTo = searchParams.get('dateTo')
    const photographer = searchParams.get('photographer')
    const location = searchParams.get('location')
    const album = searchParams.get('album')

    const urlFilters = {
      edition: edition || undefined,
      featured:
        featured === 'true' ? true : featured === 'false' ? false : undefined,
      speakerId: speakerId || undefined,
      untagged: untagged === 'true' ? true : undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      photographerSearch: photographer || undefined,
      locationSearch: location || undefined,
      album: album || undefined,
    }

    const urlHasFilters = hasGalleryFilters(urlFilters)
    // An EMPTY URL is a state too: navigating Back from `?edition=…` to the
    // bare page must land on the current edition, not keep the last filters.
    if (urlHasFilters || hasGalleryFilters(appliedFilters.current)) {
      onFiltersChange(urlFilters)
      setSelectedSpeaker(
        speakerId ? { _id: speakerId, name: 'Selected speaker' } : null,
      )
      setLocalDateFrom(dateFrom || '')
      setLocalDateTo(dateTo || '')
      setLocalPhotographer(photographer || '')
      setLocalLocation(location || '')
    }
  }, [onFiltersChange, searchParams])

  const updateURL = useCallback(
    (newFilters: typeof filters) => {
      const params = new URLSearchParams()

      if (newFilters.edition) {
        params.set('edition', newFilters.edition)
      }
      if (newFilters.featured !== undefined) {
        params.set('featured', String(newFilters.featured))
      }
      if (newFilters.speakerId) {
        params.set('speakerId', newFilters.speakerId)
      }
      if (newFilters.untagged) {
        params.set('untagged', 'true')
      }
      if (newFilters.dateFrom) {
        params.set('dateFrom', newFilters.dateFrom)
      }
      if (newFilters.dateTo) {
        params.set('dateTo', newFilters.dateTo)
      }
      if (newFilters.photographerSearch) {
        params.set('photographer', newFilters.photographerSearch)
      }
      if (newFilters.locationSearch) {
        params.set('location', newFilters.locationSearch)
      }
      if (newFilters.album) {
        params.set('album', newFilters.album)
      }

      const queryString = params.toString()
      router.push(queryString ? `${pathname}?${queryString}` : pathname)
    },
    [router, pathname],
  )

  const { data: searchResults } = api.speaker.admin.search.useQuery(
    { query: debouncedQuery, includeFeatured: true },
    {
      enabled: debouncedQuery.length > 0,
    },
  )

  const handleEditionChange = (edition: string | undefined) => {
    // Albums belong to one edition: an album id never carries over.
    const newFilters = { ...filters, edition, album: undefined }
    onFiltersChange(newFilters)
    updateURL(newFilters)
  }

  const handleFeaturedChange = (value: string) => {
    const newFeatured = value === 'all' ? undefined : value === 'featured'
    const newFilters = { ...filters, featured: newFeatured }
    onFiltersChange(newFilters)
    updateURL(newFilters)
  }

  const handleSpeakerSelect = (
    speaker: { _id: string; name: string } | null,
  ) => {
    setSelectedSpeaker(speaker)
    const newFilters = {
      ...filters,
      speakerId: speaker?._id,
      untagged: speaker ? undefined : filters.untagged,
    }
    onFiltersChange(newFilters)
    updateURL(newFilters)
    setSpeakerQuery('')
  }

  const handleUntaggedToggle = () => {
    const nextUntagged = filters.untagged ? undefined : true
    if (nextUntagged) {
      setSelectedSpeaker(null)
      setSpeakerQuery('')
    }
    const newFilters = {
      ...filters,
      untagged: nextUntagged,
      speakerId: nextUntagged ? undefined : filters.speakerId,
    }
    onFiltersChange(newFilters)
    updateURL(newFilters)
  }

  const clearSpeakerFilter = () => {
    setSelectedSpeaker(null)
    setSpeakerQuery('')
    const newFilters = { ...filters, speakerId: undefined }
    onFiltersChange(newFilters)
    updateURL(newFilters)
  }

  const clearAllFilters = () => {
    setSelectedSpeaker(null)
    setSpeakerQuery('')
    setLocalDateFrom('')
    setLocalDateTo('')
    setLocalPhotographer('')
    setLocalLocation('')
    const newFilters = {
      edition: undefined,
      featured: undefined,
      speakerId: undefined,
      untagged: undefined,
      dateFrom: undefined,
      dateTo: undefined,
      photographerSearch: undefined,
      locationSearch: undefined,
      album: undefined,
    }
    onFiltersChange(newFilters)
    updateURL(newFilters)
  }

  const hasActiveFilters =
    filters.edition !== undefined ||
    filters.featured !== undefined ||
    filters.speakerId !== undefined ||
    filters.untagged !== undefined ||
    filters.dateFrom !== undefined ||
    filters.dateTo !== undefined ||
    filters.photographerSearch !== undefined ||
    filters.locationSearch !== undefined ||
    filters.album !== undefined

  // `''` and `undefined` are the same "no filter": comparing them as different
  // made these effects fire on mount and wipe every deep-linked filter (#1191).
  useEffect(() => {
    if ((debouncedPhotographer || undefined) !== filters.photographerSearch) {
      const newFilters = {
        ...filters,
        photographerSearch: debouncedPhotographer || undefined,
      }
      onFiltersChange(newFilters)
      updateURL(newFilters)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filters and callbacks are stable
  }, [debouncedPhotographer])

  useEffect(() => {
    if ((debouncedLocation || undefined) !== filters.locationSearch) {
      const newFilters = {
        ...filters,
        locationSearch: debouncedLocation || undefined,
      }
      onFiltersChange(newFilters)
      updateURL(newFilters)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filters and callbacks are stable
  }, [debouncedLocation])

  const activeFilterCount = [
    filters.edition,
    filters.featured,
    filters.speakerId,
    filters.untagged,
    filters.dateFrom,
    filters.dateTo,
    filters.photographerSearch,
    filters.locationSearch,
    filters.album,
  ].filter((value) => value !== undefined && value !== '').length

  const renderControls = (idPrefix: string, stacked: boolean) => {
    const fieldWidth = (inline: string) => (stacked ? 'w-full' : inline)
    return (
      <>
        {/* Edition Filter (#1191): only when the organization has previous editions */}
        <EditionSelect
          id={`${idPrefix}-edition`}
          editions={editions}
          value={filters.edition}
          onChange={handleEditionChange}
          className={fieldWidth('w-72')}
        />

        {/* Featured Filter */}
        <div className={clsx('relative', stacked && 'w-full')}>
          <StarIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <select
            id={`${idPrefix}-featured`}
            value={
              filters.featured === undefined
                ? 'all'
                : filters.featured
                  ? 'featured'
                  : 'non-featured'
            }
            onChange={(e) => handleFeaturedChange(e.target.value)}
            className={clsx(
              'h-11 appearance-none rounded-md border border-gray-300 py-1.5 pr-8 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white',
              fieldWidth('w-32'),
            )}
            aria-label="Featured filter"
          >
            <option value="all">All</option>
            <option value="featured">Featured</option>
            <option value="non-featured">Regular</option>
          </select>
          <ChevronUpDownIcon className="pointer-events-none absolute top-1/2 right-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        </div>

        {/* Speaker Filter */}
        {selectedSpeaker ? (
          <div
            className={clsx(
              'flex h-11 items-center gap-1 rounded-md border border-gray-300 bg-gray-50 px-2 text-sm lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white',
              stacked && 'w-full',
            )}
          >
            <UserIcon className="h-4 w-4 text-gray-400" />
            <span className="max-w-32 truncate">{selectedSpeaker.name}</span>
            <button
              type="button"
              onClick={clearSpeakerFilter}
              className="rounded p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              aria-label="Clear speaker filter"
            >
              <XMarkIcon className="size-4" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <Combobox value={selectedSpeaker} onChange={handleSpeakerSelect}>
            <div className={clsx('relative', stacked && 'w-full')}>
              <UserIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <Combobox.Input
                id={`${idPrefix}-speaker`}
                className={clsx(
                  'h-11 rounded-md border border-gray-300 py-1.5 pr-8 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:placeholder-gray-500',
                  fieldWidth('w-40'),
                )}
                displayValue={(speaker: { _id: string; name: string } | null) =>
                  speaker?.name || ''
                }
                onChange={(event) => setSpeakerQuery(event.target.value)}
                placeholder="Speaker"
                value={speakerQuery}
              />
              <Combobox.Button className="absolute inset-y-0 right-0 flex items-center pr-2">
                <ChevronUpDownIcon className="h-4 w-4 text-gray-400" />
              </Combobox.Button>
              {searchResults && searchResults.length > 0 && (
                <Combobox.Options className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-white py-1 text-sm shadow-lg ring-1 ring-black/5 focus:outline-none dark:bg-gray-800">
                  {searchResults.map((speaker) => (
                    <Combobox.Option
                      key={speaker._id}
                      value={speaker}
                      className={({ active }) =>
                        `relative cursor-default py-2 pr-4 pl-3 select-none ${
                          active
                            ? 'bg-indigo-600 text-white'
                            : 'text-gray-900 dark:text-gray-100'
                        }`
                      }
                    >
                      <span className="block truncate">{speaker.name}</span>
                    </Combobox.Option>
                  ))}
                </Combobox.Options>
              )}
            </div>
          </Combobox>
        )}

        {/* Untagged Filter */}
        <button
          type="button"
          onClick={handleUntaggedToggle}
          aria-pressed={!!filters.untagged}
          className={clsx(
            'inline-flex h-11 items-center gap-1.5 rounded-md border px-3 text-sm font-medium transition-colors lg:h-9',
            stacked && 'w-full justify-center',
            filters.untagged
              ? 'border-indigo-600 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-500/15 dark:text-indigo-300'
              : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700',
          )}
        >
          <TagIcon className="size-4" aria-hidden="true" />
          Untagged
        </button>

        {/* Photographer Filter */}
        <div className={clsx('relative', stacked && 'w-full')}>
          <CameraIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            id={`${idPrefix}-photographer`}
            value={localPhotographer}
            onChange={(e) => setLocalPhotographer(e.target.value)}
            placeholder="Photographer"
            className={clsx(
              'h-11 rounded-md border border-gray-300 py-1.5 pr-3 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:placeholder-gray-500',
              fieldWidth('w-36'),
            )}
            aria-label="Filter by photographer"
          />
        </div>

        {/* Location Filter */}
        <div className={clsx('relative', stacked && 'w-full')}>
          <MapPinIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            id={`${idPrefix}-location`}
            value={localLocation}
            onChange={(e) => setLocalLocation(e.target.value)}
            placeholder="Location"
            className={clsx(
              'h-11 rounded-md border border-gray-300 py-1.5 pr-3 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:placeholder-gray-500',
              fieldWidth('w-32'),
            )}
            aria-label="Filter by location"
          />
        </div>

        {/* Date From Filter */}
        <div className={clsx('relative', stacked && 'w-full')}>
          <CalendarIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="date"
            id={`${idPrefix}-date-from`}
            value={localDateFrom}
            onChange={(e) => {
              setLocalDateFrom(e.target.value)
              const newFilters = {
                ...filters,
                dateFrom: e.target.value || undefined,
              }
              onFiltersChange(newFilters)
              updateURL(newFilters)
            }}
            className={clsx(
              'h-11 rounded-md border border-gray-300 py-1.5 pr-3 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:scheme-dark',
              fieldWidth('w-36'),
            )}
            aria-label="Filter from date"
          />
        </div>

        {/* Date To Filter */}
        <div className={clsx('relative', stacked && 'w-full')}>
          <CalendarIcon className="pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="date"
            id={`${idPrefix}-date-to`}
            value={localDateTo}
            onChange={(e) => {
              setLocalDateTo(e.target.value)
              const newFilters = {
                ...filters,
                dateTo: e.target.value || undefined,
              }
              onFiltersChange(newFilters)
              updateURL(newFilters)
            }}
            className={clsx(
              'h-11 rounded-md border border-gray-300 py-1.5 pr-3 pl-8 text-sm focus:border-indigo-500 focus:ring-indigo-500 focus:outline-none lg:h-9 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:scheme-dark',
              fieldWidth('w-36'),
            )}
            aria-label="Filter to date"
          />
        </div>

        {/* Clear All Button (desktop only; the sheet footer provides its own) */}
        {hasActiveFilters && !stacked && (
          <button
            onClick={clearAllFilters}
            className="h-11 rounded-md bg-gray-100 px-3 text-sm font-medium text-gray-700 hover:bg-gray-200 lg:h-9 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
            aria-label="Clear all filters"
          >
            Clear
          </button>
        )}
      </>
    )
  }

  return (
    <div className="rounded-lg bg-white p-3 shadow dark:bg-gray-900 dark:ring-1 dark:ring-gray-800">
      <AdminFilterBar
        variant="bare"
        filters={[]}
        activeFilterCount={activeFilterCount}
        onClearAll={hasActiveFilters ? clearAllFilters : undefined}
        desktopExtra={
          <div className="flex flex-wrap items-center gap-2">
            {renderControls('gallery', false)}
          </div>
        }
        sheetExtra={
          <div className="flex flex-col gap-3">
            {renderControls('gallery-sheet', true)}
          </div>
        }
      />
      {albums && (
        <div className="mt-3 border-t border-gray-100 pt-3 dark:border-gray-800">
          <AlbumChips
            albums={albums.folders}
            unfiledCount={albums.unfiledCount}
            value={filters.album}
            onChange={(album) => {
              const newFilters = { ...filters, album }
              onFiltersChange(newFilters)
              updateURL(newFilters)
            }}
            onManage={onManageAlbums}
            readOnly={readOnly}
          />
        </div>
      )}
    </div>
  )
}
