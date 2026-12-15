'use client'

import { useEffect, useRef } from 'react'
import clsx from 'clsx'
import {
  ExclamationTriangleIcon,
  FolderIcon,
  LockClosedIcon,
  UserIcon,
} from '@heroicons/react/24/outline'
import {
  type AlbumVisibility,
  type GalleryAlbum,
  UNFILED,
  UNFILED_LABEL,
  VISIBILITY_LABEL,
  photos,
} from './albums'

interface AlbumChipsProps {
  /** Albums of the edition shown, in creation order. */
  albums: GalleryAlbum[]
  unfiledCount: number
  /** `?album=`: `undefined` = All, `'none'` = unfiled, else an album id. */
  value?: string
  onChange: (value: string | undefined) => void
  /** Opens "Manage albums"; the button is hidden without it or when `readOnly`. */
  onManage?: () => void
  /** Previous edition: chips still filter, nothing is managed. */
  readOnly?: boolean
}

export function VisibilityIcon({
  visibility,
  className,
}: {
  visibility: AlbumVisibility
  className?: string
}) {
  if (visibility === 'public') return null
  const Icon = visibility === 'speakers' ? LockClosedIcon : UserIcon
  const label = `Visibility: ${VISIBILITY_LABEL[visibility]}`
  return (
    <span title={label} className="inline-flex">
      <Icon className={className ?? 'size-4'} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  )
}

function Chip({
  active,
  onClick,
  label,
  count,
  visibility,
}: {
  active: boolean
  onClick: () => void
  label: string
  count: number
  visibility?: AlbumVisibility
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={`${label}${
        visibility && visibility !== 'public'
          ? `, visibility ${VISIBILITY_LABEL[visibility]}`
          : ''
      }, ${photos(count)}`}
      title={
        visibility && visibility !== 'public'
          ? `Visibility: ${VISIBILITY_LABEL[visibility]}`
          : undefined
      }
      className={clsx(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap ring-1 ring-inset focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600',
        active
          ? 'bg-indigo-600 text-white ring-indigo-600 dark:bg-indigo-500 dark:ring-indigo-500'
          : 'bg-white text-gray-700 ring-gray-300 hover:bg-gray-50 dark:bg-white/5 dark:text-gray-200 dark:ring-white/10 dark:hover:bg-white/10',
      )}
    >
      {visibility && visibility !== 'public' && (
        <span aria-hidden="true">
          {visibility === 'speakers' ? (
            <LockClosedIcon className="size-4" />
          ) : (
            <UserIcon className="size-4" />
          )}
        </span>
      )}
      <span>{label}</span>
      <span
        aria-hidden="true"
        className={clsx(
          'rounded-full px-1.5 text-xs tabular-nums',
          active
            ? 'bg-white/20'
            : 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300',
        )}
      >
        {count}
      </span>
    </button>
  )
}

export function AlbumChips({
  albums,
  unfiledCount,
  value,
  onChange,
  onManage,
  readOnly = false,
}: AlbumChipsProps) {
  const total = unfiledCount + albums.reduce((n, a) => n + a.photoCount, 0)
  const row = useRef<HTMLDivElement>(null)
  // On a phone the row scrolls sideways: keep a deep-linked chip in view.
  // Not scrollIntoView, which also scrolls the page.
  useEffect(() => {
    const el = row.current
    const chip = el?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (el && chip) el.scrollLeft = chip.offsetLeft - el.offsetLeft - 4
  }, [value])
  const notFound =
    value !== undefined &&
    value !== UNFILED &&
    !albums.some((a) => a._id === value)

  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-2">
        <div
          ref={row}
          role="group"
          aria-label="Albums"
          className="-mx-1 flex min-w-0 flex-1 gap-2 overflow-x-auto px-1 py-1 sm:flex-wrap sm:overflow-visible"
        >
          <Chip
            active={value === undefined}
            onClick={() => onChange(undefined)}
            label="All"
            count={total}
          />
          <Chip
            active={value === UNFILED}
            onClick={() => onChange(UNFILED)}
            label={UNFILED_LABEL}
            count={unfiledCount}
          />
          {albums.map((album) => (
            <Chip
              key={album._id}
              active={value === album._id}
              onClick={() => onChange(album._id)}
              label={album.name}
              count={album.photoCount}
              visibility={album.visibility}
            />
          ))}
        </div>
        {onManage && !readOnly && (
          <button
            type="button"
            onClick={onManage}
            className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-md px-2.5 py-1.5 text-sm font-medium text-indigo-600 hover:bg-indigo-50 focus-visible:outline-2 focus-visible:outline-indigo-600 dark:text-indigo-400 dark:hover:bg-white/5"
          >
            <FolderIcon className="size-4" aria-hidden="true" />
            Manage albums
          </button>
        )}
      </div>
      {notFound && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <ExclamationTriangleIcon
            className="size-5 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-48 flex-1">
            Album not found. It may have been deleted or belong to another
            edition.
          </span>
          <button
            type="button"
            onClick={() => onChange(undefined)}
            className="font-medium underline"
          >
            Show all photos
          </button>
        </div>
      )}
    </div>
  )
}
