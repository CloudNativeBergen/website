/**
 * @vitest-environment jsdom
 *
 * Album defaults and visibility rules (#2265) outside Storybook.
 */
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { NotificationProvider } from '../NotificationProvider'
import { ImageUploadZone, initialAlbum } from './ImageUploadZone'
import { ALBUMS, PUBLIC_ALBUMS } from './albumFixtures'
import { photoVisibility } from './albums'

describe('initialAlbum', () => {
  it('has no default when any album is not public', () => {
    expect(initialAlbum(ALBUMS)).toBe('')
  })
  it('defaults to unfiled when every album is public', () => {
    expect(initialAlbum(PUBLIC_ALBUMS)).toBe('none')
  })
  it('an active chip is the choice', () => {
    expect(initialAlbum(ALBUMS, 'f-dinner')).toBe('f-dinner')
  })
})

describe('photoVisibility', () => {
  it('a dangling album reference is not public', () => {
    expect(photoVisibility({ folder: null, hasFolder: true })).not.toBe(
      'public',
    )
  })
  it('unfiled is public', () => {
    expect(photoVisibility({ folder: null })).toBe('public')
  })
})

describe('upload album default', () => {
  const zone = (folders: typeof ALBUMS) => (
    <NotificationProvider>
      <ImageUploadZone
        onUploadComplete={async () => {}}
        defaultMetadata={{ photographer: '', location: '', featured: false }}
        folders={folders}
      />
    </NotificationProvider>
  )
  it('a private album created later clears an untouched Unfiled default', () => {
    const { rerender, container } = render(zone(PUBLIC_ALBUMS))
    const select = () =>
      container.querySelector<HTMLSelectElement>('#upload-album')!
    expect(select().value).toBe('none')
    rerender(zone(ALBUMS))
    expect(select().value).toBe('')
  })
})
