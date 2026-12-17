'use client'

import { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { api } from '@/lib/trpc/client'
import type { SpeakerAlbum } from '@/lib/gallery/folders'
import { SpeakerAlbumCards } from './SpeakerAlbumCards'

interface SpeakerAlbumsProps {
  /** The edition the albums belong to; the server checks it is the speaker's. */
  edition: string
  albums: SpeakerAlbum[]
  conferenceName: string
}

/** The album cards of one edition, with the open album's photos paged in. */
export function SpeakerAlbums({
  edition,
  albums,
  conferenceName,
}: SpeakerAlbumsProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const utils = api.useUtils()

  const deepLinkedEdition = searchParams?.get('edition')
  const deepLinkedAlbum =
    deepLinkedEdition === edition ? searchParams?.get('album') : null
  const initialAlbumId =
    deepLinkedAlbum && albums.some((a) => a._id === deepLinkedAlbum)
      ? deepLinkedAlbum
      : null
  const initialImageId = initialAlbumId ? searchParams?.get('img') : null

  const [album, setAlbum] = useState<string | null>(initialAlbumId)
  const query = api.gallery.speakerAlbumPhotos.useInfiniteQuery(
    { edition, album: album ?? 'none' },
    {
      enabled: album !== null,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
  )

  // An album emptied by untagging answers NOT_FOUND: show it as empty.
  const emptied =
    !!album &&
    query.isError &&
    !query.isFetchNextPageError &&
    query.error.data?.code === 'NOT_FOUND'

  const photos =
    album && emptied
      ? { [album]: { images: [], hasMore: false } }
      : album && query.data
        ? {
            [album]: {
              images: query.data.pages.flatMap((p) => p.images),
              hasMore: !!query.hasNextPage,
              isLoadingMore: query.isFetchingNextPage,
              loadMoreFailed: query.isFetchNextPageError,
            },
          }
        : {}

  return (
    <SpeakerAlbumCards
      albums={albums}
      conferenceName={conferenceName}
      photos={photos}
      onOpenAlbum={setAlbum}
      onLoadMore={() => void query.fetchNextPage()}
      onImageUpdated={() => {
        // Untag: reload the open album and the server-rendered counts.
        void utils.gallery.speakerAlbumPhotos.invalidate()
        router.refresh()
      }}
      // Only a failed FIRST page is shown on the grid; a failed next page
      // shows in the open album, which keeps its loaded photos.
      error={
        query.isError && !query.data && !emptied ? query.error.message : null
      }
      onRetry={() => void query.refetch()}
      initialAlbumId={initialAlbumId}
      initialImageId={initialImageId}
    />
  )
}
