'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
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
  const utils = api.useUtils()
  const [album, setAlbum] = useState<string | null>(null)
  const query = api.gallery.speakerAlbumPhotos.useInfiniteQuery(
    { edition, album: album ?? 'none' },
    {
      enabled: album !== null,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
  )

  const photos =
    album && query.data
      ? {
          [album]: {
            images: query.data.pages.flatMap((p) => p.images),
            hasMore: !!query.hasNextPage,
            isLoadingMore: query.isFetchingNextPage,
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
      error={query.error ? query.error.message : null}
      onRetry={() => void query.refetch()}
    />
  )
}
