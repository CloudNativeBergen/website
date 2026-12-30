/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { GalleryModal } from '@/components/GalleryModal'
import { downloadHref } from '@/lib/gallery/download'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { speaker: { _id: 'me' } } }),
}))

const mutateAsync = vi.fn(async () => {})
vi.mock('@/lib/trpc/client', () => ({
  api: {
    gallery: {
      untagSelf: {
        useMutation: () => ({ mutateAsync, reset: () => {}, isPending: false }),
      },
    },
  },
}))

const img = (id: string): GalleryImageWithSpeakers =>
  ({
    _id: id,
    imageUrl: 'https://example.test/a.jpg',
    speakers: [{ _id: 'me', name: 'Me' }],
  }) as GalleryImageWithSpeakers

afterEach(cleanup)

describe('GalleryModal', () => {
  it('asks before untagging, with the stronger copy in a tagged album', () => {
    render(
      <GalleryModal
        isOpen
        onClose={() => {}}
        images={[img('a')]}
        albumVisibility="tagged"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Remove Me/ }))
    expect(mutateAsync).not.toHaveBeenCalled()
    expect(screen.getByText(/cannot be re-tagged/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove me' }))
    expect(mutateAsync).toHaveBeenCalledWith({ imageId: 'a' })
  })

  it('uses the plain copy outside tagged albums', () => {
    render(<GalleryModal isOpen onClose={() => {}} images={[img('a')]} />)
    fireEvent.click(screen.getByRole('button', { name: /Remove Me/ }))
    expect(screen.queryByText(/cannot be re-tagged/)).toBeNull()
  })

  it('requests the next page once on reaching the last loaded photo', () => {
    const onLoadMore = vi.fn()
    const { rerender } = render(
      <GalleryModal
        isOpen
        onClose={() => {}}
        images={[img('a')]}
        hasMore
        onLoadMore={onLoadMore}
      />,
    )
    rerender(
      <GalleryModal
        isOpen
        onClose={() => {}}
        images={[img('a')]}
        hasMore
        onLoadMore={() => onLoadMore()}
      />,
    )
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it('keeps the photo being viewed when the next page arrives', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => img(`p${i}`))
    const { rerender } = render(
      <GalleryModal isOpen onClose={() => {}} images={many(3)} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Go to image 3' }))
    expect(screen.getByRole('dialog', { name: /image ?3 of 3/ })).toBeTruthy()
    rerender(<GalleryModal isOpen onClose={() => {}} images={many(6)} />)
    expect(screen.getByRole('dialog', { name: /image ?3 of 6/ })).toBeTruthy()
  })

  it('focuses Cancel, not the irreversible button, and Cancel returns focus', () => {
    render(<GalleryModal isOpen onClose={() => {}} images={[img('a')]} />)
    fireEvent.click(screen.getByRole('button', { name: /Remove Me/ }))
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Cancel' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: /Remove Me/ }),
    )
  })

  it('a failed next page keeps the photos and offers a retry tile', () => {
    const onLoadMore = vi.fn()
    render(
      <GalleryModal
        isOpen
        onClose={() => {}}
        images={[img('a'), img('b')]}
        hasMore
        loadMoreFailed
        onLoadMore={onLoadMore}
      />,
    )
    expect(screen.getByRole('dialog', { name: /image ?1 of 2/ })).toBeTruthy()
    onLoadMore.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it('downloads the full-size asset with its own extension', () => {
    const photo = {
      ...img('a'),
      imageUrl: 'https://cdn.sanity.io/images/p/d/abc-4000x3000.png',
      image: { asset: { _ref: 'image-abc-4000x3000-png' }, crop: {} },
    } as unknown as GalleryImageWithSpeakers
    expect(downloadHref(photo)).toBe(
      'https://cdn.sanity.io/images/p/d/abc-4000x3000.png?dl=photo-a.png&q=100',
    )
  })
})
