'use client'

import { useState } from 'react'
import { TrashIcon } from '@heroicons/react/24/outline'
import { ModalShell } from '@/components/ModalShell'
import { AdminButton } from '@/components/admin/AdminButton'
import { ConfirmationModal } from '../ConfirmationModal'
import {
  type AlbumVisibility,
  type GalleryAlbum,
  VISIBILITY_AUDIENCE,
  VISIBILITY_HELP,
  VISIBILITY_LABEL,
  isMoreOpen,
  photos,
} from './albums'

const LEVELS: AlbumVisibility[] = ['public', 'speakers', 'tagged']

const inputClass =
  'block h-9 w-full rounded-md border-0 px-3 text-sm text-gray-900 ring-1 ring-gray-300 ring-inset focus:ring-2 focus:ring-indigo-600 focus:ring-inset dark:bg-white/5 dark:text-white dark:ring-white/10 dark:focus:ring-indigo-500'

interface ManageAlbumsDialogProps {
  isOpen: boolean
  onClose: () => void
  albums: GalleryAlbum[]
  onCreate: (input: { name: string; visibility: AlbumVisibility }) => void
  onUpdate: (input: {
    id: string
    name?: string
    visibility?: AlbumVisibility
  }) => void
  onDelete: (id: string) => void
  /** Previous edition: the dialog never renders. */
  readOnly?: boolean
}

function VisibilitySelect({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string
  value: AlbumVisibility | ''
  onChange: (v: AlbumVisibility) => void
  placeholder?: boolean
}) {
  return (
    <>
      <select
        id={id}
        value={value}
        required
        onChange={(e) => onChange(e.target.value as AlbumVisibility)}
        className={inputClass}
      >
        {placeholder && (
          <option value="" disabled>
            Choose who can see it…
          </option>
        )}
        {LEVELS.map((level) => (
          <option key={level} value={level}>
            {VISIBILITY_LABEL[level]}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
        {value
          ? VISIBILITY_HELP[value]
          : 'Required. Decides who sees its photos.'}
      </p>
    </>
  )
}

export function ManageAlbumsDialog({
  isOpen,
  onClose,
  albums,
  onCreate,
  onUpdate,
  onDelete,
  readOnly = false,
}: ManageAlbumsDialogProps) {
  const [names, setNames] = useState<Record<string, string>>({})
  const [newName, setNewName] = useState('')
  const [newVisibility, setNewVisibility] = useState<AlbumVisibility | ''>('')
  const [pending, setPending] = useState<{
    album: GalleryAlbum
    visibility: AlbumVisibility
  } | null>(null)

  if (readOnly) return null

  const commitName = (album: GalleryAlbum) => {
    const name = names[album._id]?.trim()
    if (name && name !== album.name) onUpdate({ id: album._id, name })
  }

  const changeVisibility = (
    album: GalleryAlbum,
    visibility: AlbumVisibility,
  ) => {
    if (visibility === album.visibility) return
    // More private applies at once; more open asks first.
    if (isMoreOpen(album.visibility, visibility))
      setPending({ album, visibility })
    else onUpdate({ id: album._id, visibility })
  }

  const canAdd = newName.trim() !== '' && newVisibility !== ''

  return (
    <>
      <ModalShell
        isOpen={isOpen && !pending}
        onClose={onClose}
        size="2xl"
        title="Manage albums"
        subtitle="An album's visibility applies to all its photos."
      >
        <ul className="divide-y divide-gray-200 dark:divide-white/10">
          {albums.length === 0 && (
            <li className="py-3 text-sm text-gray-500 dark:text-gray-400">
              No albums yet.
            </li>
          )}
          {albums.map((album) => (
            <li
              key={album._id}
              className="grid grid-cols-1 gap-2 py-3 sm:grid-cols-[1fr_1fr_auto] sm:items-start"
            >
              <div>
                <label htmlFor={`name-${album._id}`} className="sr-only">
                  Album name
                </label>
                <input
                  id={`name-${album._id}`}
                  value={names[album._id] ?? album.name}
                  onChange={(e) =>
                    setNames((n) => ({ ...n, [album._id]: e.target.value }))
                  }
                  onBlur={() => commitName(album)}
                  onKeyDown={(e) => e.key === 'Enter' && commitName(album)}
                  className={inputClass}
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {photos(album.photoCount)}
                </p>
              </div>
              <div>
                <label htmlFor={`vis-${album._id}`} className="sr-only">
                  Visibility of {album.name}
                </label>
                <VisibilitySelect
                  id={`vis-${album._id}`}
                  value={album.visibility}
                  onChange={(v) => changeVisibility(album, v)}
                />
              </div>
              <button
                type="button"
                // aria-disabled, not disabled: the tooltip must stay reachable.
                aria-disabled={album.photoCount > 0}
                title={
                  album.photoCount > 0
                    ? `Move or delete the ${photos(album.photoCount)} first`
                    : `Delete ${album.name}`
                }
                aria-label={
                  album.photoCount > 0
                    ? `Delete ${album.name}: move or delete the ${photos(album.photoCount)} first`
                    : `Delete ${album.name}`
                }
                onClick={() => album.photoCount === 0 && onDelete(album._id)}
                className="justify-self-start rounded-md p-2 text-red-600 hover:bg-red-50 aria-disabled:cursor-not-allowed aria-disabled:text-gray-400 aria-disabled:hover:bg-transparent dark:text-red-400 dark:hover:bg-white/5 dark:aria-disabled:text-gray-600"
              >
                <TrashIcon className="size-5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>

        <form
          className="mt-4 grid grid-cols-1 gap-2 border-t border-gray-200 pt-4 sm:grid-cols-[1fr_1fr_auto] sm:items-start dark:border-white/10"
          onSubmit={(e) => {
            e.preventDefault()
            if (!canAdd) return
            onCreate({ name: newName.trim(), visibility: newVisibility })
            setNewName('')
            setNewVisibility('')
          }}
        >
          <div>
            <label
              htmlFor="new-album-name"
              className="mb-1 block text-sm font-medium text-gray-900 dark:text-white"
            >
              New album
            </label>
            <input
              id="new-album-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Speaker dinner"
              className={inputClass}
            />
          </div>
          <div>
            <label
              htmlFor="new-album-visibility"
              className="mb-1 block text-sm font-medium text-gray-900 dark:text-white"
            >
              Visibility
            </label>
            <VisibilitySelect
              id="new-album-visibility"
              value={newVisibility}
              onChange={setNewVisibility}
              placeholder
            />
          </div>
          <AdminButton
            type="submit"
            size="sm"
            disabled={!canAdd}
            className="h-9 sm:mt-6"
          >
            Add album
          </AdminButton>
        </form>
      </ModalShell>

      <ConfirmationModal
        isOpen={!!pending}
        onClose={() => setPending(null)}
        onConfirm={() => {
          if (pending)
            onUpdate({ id: pending.album._id, visibility: pending.visibility })
          setPending(null)
        }}
        variant="warning"
        title={`Make "${pending?.album.name}" ${pending ? VISIBILITY_LABEL[pending.visibility] : ''}?`}
        message={
          pending
            ? `${photos(pending.album.photoCount)} ${pending.album.photoCount === 1 ? 'becomes' : 'become'} visible to ${VISIBILITY_AUDIENCE[pending.visibility]}.`
            : ''
        }
        confirmButtonText="Change visibility"
      />
    </>
  )
}
