/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ALBUMS } from './albumFixtures'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import { ImageGrid } from './ImageGrid'

const image = {
  _id: 'img-1',
  _rev: 'rev-1',
  _createdAt: '2025-10-28T14:30:00Z',
  _updatedAt: '2025-10-28T14:30:00Z',
  photographer: 'Olav Nordmann',
  date: '2025-10-28T14:30:00Z',
  location: 'Grieghallen, Bergen',
  featured: false,
  image: {
    _type: 'image',
    asset: { _ref: 'image-a-10x10-jpg', _type: 'reference' },
  },
  imageAlt: 'Picture img-1',
  speakers: [],
} as unknown as GalleryImageWithSpeakers

describe('ImageGrid', () => {
  it('shows the photo date in Oslo time, not the raw ISO string', () => {
    const { container } = render(
      <ImageGrid
        images={[image]}
        onImageUpdate={vi.fn()}
        onImageDelete={vi.fn()}
        onToggleFeatured={vi.fn()}
        selectedImages={[]}
        onSelectionChange={vi.fn()}
      />,
    )
    expect(container.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/)
    expect(container.textContent).toContain('15:30')
  })

  it('moves exactly the shown photos the warning counted, never an off-page id', () => {
    const onBulkMove = vi.fn()
    const priv = {
      ...image,
      folder: {
        _id: 'f-dinner',
        name: 'Speaker dinner',
        visibility: 'speakers',
      },
    } as GalleryImageWithSpeakers
    render(
      <ImageGrid
        images={[priv]}
        onImageUpdate={vi.fn()}
        onImageDelete={vi.fn()}
        onToggleFeatured={vi.fn()}
        selectedImages={['img-1', 'img-on-page-2']}
        onSelectionChange={vi.fn()}
        folders={ALBUMS}
        onBulkMove={onBulkMove}
      />,
    )
    fireEvent.click(screen.getByText('Move to album…'))
    fireEvent.change(screen.getByLabelText('Album'), {
      target: { value: 'none' },
    })
    expect(screen.getByText(/1 photo becomes visible/)).toBeTruthy()
    fireEvent.click(screen.getByText('Move and publish'))
    expect(onBulkMove).toHaveBeenCalledWith(['img-1'], null)
  })

  it('says publish only when the target album is public', () => {
    const headshot = {
      ...image,
      folder: { _id: 'f-heads', name: 'Headshots', visibility: 'tagged' },
    } as GalleryImageWithSpeakers
    render(
      <ImageGrid
        images={[headshot]}
        onImageUpdate={vi.fn()}
        onImageDelete={vi.fn()}
        onToggleFeatured={vi.fn()}
        selectedImages={['img-1']}
        onSelectionChange={vi.fn()}
        folders={ALBUMS}
        onBulkMove={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByText('Move to album…'))
    fireEvent.change(screen.getByLabelText('Album'), {
      target: { value: 'f-dinner' },
    })
    expect(screen.getByText('Move and show')).toBeTruthy()
    expect(screen.queryByText('Move and publish')).toBeNull()
  })

  it.each([false, true])('offers the full-size download, readOnly %s', (ro) => {
    render(
      <ImageGrid
        images={[
          {
            ...image,
            imageUrl: 'https://cdn.sanity.io/images/p/d/a-10x10.jpg',
          },
        ]}
        onImageUpdate={vi.fn()}
        onImageDelete={vi.fn()}
        onToggleFeatured={vi.fn()}
        selectedImages={[]}
        onSelectionChange={vi.fn()}
        readOnly={ro}
      />,
    )
    expect(
      screen
        .getByRole('link', { name: 'Download full-size photo: Picture img-1' })
        .getAttribute('href'),
    ).toBe(
      'https://cdn.sanity.io/images/p/d/a-10x10.jpg?dl=photo-img-1.jpg&q=100',
    )
    expect(screen.queryByRole('button', { name: /^Delete/ }) === null).toBe(ro)
  })

  it('offers no download on a card without a photo', () => {
    render(
      <ImageGrid
        images={[{ ...image, image: undefined, imageUrl: undefined } as never]}
        onImageUpdate={vi.fn()}
        onImageDelete={vi.fn()}
        onToggleFeatured={vi.fn()}
        selectedImages={[]}
        onSelectionChange={vi.fn()}
      />,
    )
    expect(screen.getByText('No image')).toBeTruthy()
    expect(screen.queryByLabelText(/Download/)).toBeNull()
  })
})
