/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SpeakerAlbums } from './SpeakerAlbums'
import type { SpeakerAlbum } from '@/lib/gallery/folders'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { speaker: { _id: 'me' } } }),
}))

const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
  useSearchParams: () => new URLSearchParams(),
}))

const invalidate = vi.fn()
const useInfiniteQuery = vi.fn()
vi.mock('@/lib/trpc/client', () => ({
  api: {
    useUtils: () => ({ gallery: { speakerAlbumPhotos: { invalidate } } }),
    gallery: {
      speakerAlbumPhotos: {
        useInfiniteQuery: (...a: unknown[]) => useInfiniteQuery(...a),
      },
      untagSelf: {
        // Untag succeeds at once and runs the modal's onSuccess.
        useMutation: (o: { onSuccess: () => void }) => ({
          mutateAsync: async () => o.onSuccess(),
          mutate: () => o.onSuccess(),
          reset: () => {},
          isPending: false,
        }),
      },
    },
  },
}))

const photo = {
  _id: 'p1',
  imageUrl: 'https://example.test/a.jpg',
  speakers: [{ _id: 'me', name: 'Me' }],
} as GalleryImageWithSpeakers

const album: SpeakerAlbum = {
  _id: 'f-1',
  name: 'Day 1',
  visibility: 'tagged',
  photoCount: 1,
  cover: photo,
}

afterEach(cleanup)

describe('SpeakerAlbums', () => {
  it('asks for the opened album of THIS edition', () => {
    useInfiniteQuery.mockReturnValue({ data: undefined })
    render(
      <SpeakerAlbums edition="conf-0" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    expect(useInfiniteQuery).toHaveBeenLastCalledWith(
      { edition: 'conf-0', album: 'f-1' },
      expect.objectContaining({ enabled: true }),
    )
  })

  it('untag reloads the album pages and the server-rendered album counts', async () => {
    useInfiniteQuery.mockReturnValue({
      data: { pages: [{ images: [photo], nextCursor: null }] },
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
      error: null,
    })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    fireEvent.click(screen.getByRole('button', { name: /Remove Me/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove me' }))
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('shows a pending card while the first page loads', () => {
    useInfiniteQuery.mockReturnValue({ data: undefined, isError: false })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    const card = screen.getByRole('button', { name: /Day 1/ })
    fireEvent.click(card)
    expect(card.getAttribute('aria-busy')).toBe('true')
  })

  it('a failed next page keeps the grid and the open album', () => {
    useInfiniteQuery.mockReturnValue({
      data: { pages: [{ images: [photo], nextCursor: 1 }] },
      hasNextPage: true,
      isFetchingNextPage: false,
      isFetchNextPageError: true,
      isError: true,
      error: { message: 'boom' },
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    expect(screen.queryByText(/Could not load your photos/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('an album emptied by untagging shows an empty message, not a load error', () => {
    useInfiniteQuery.mockReturnValue({
      data: undefined,
      isError: true,
      error: { message: 'Album not found', data: { code: 'NOT_FOUND' } },
      refetch: vi.fn(),
    })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    expect(screen.getByText('No photos in this album.')).toBeTruthy()
    expect(screen.queryByText(/Could not load your photos/)).toBeNull()
  })

  it('any other first-page error still shows the load error', () => {
    useInfiniteQuery.mockReturnValue({
      data: undefined,
      isError: true,
      error: { message: 'boom', data: { code: 'INTERNAL_SERVER_ERROR' } },
      refetch: vi.fn(),
    })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    expect(screen.getByText(/Could not load your photos/)).toBeTruthy()
    expect(screen.queryByText('No photos in this album.')).toBeNull()
  })

  it('a NOT_FOUND on the next page keeps the loaded photos', () => {
    useInfiniteQuery.mockReturnValue({
      data: { pages: [{ images: [photo], nextCursor: 1 }] },
      hasNextPage: true,
      isFetchingNextPage: false,
      isFetchNextPageError: true,
      isError: true,
      error: { message: 'Album not found', data: { code: 'NOT_FOUND' } },
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    })
    render(
      <SpeakerAlbums edition="conf-1" albums={[album]} conferenceName="CND" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Day 1/ }))
    expect(screen.queryByText('No photos in this album.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
