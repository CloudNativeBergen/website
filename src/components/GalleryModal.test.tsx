/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { GalleryModal } from '@/components/GalleryModal'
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
})
