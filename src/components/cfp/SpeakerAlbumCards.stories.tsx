import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { http, HttpResponse } from 'msw'
import { useState } from 'react'
import { expect, fn, userEvent, within } from 'storybook/test'
import { SpeakerAlbumCards, type SpeakerAlbumPhotos } from './SpeakerAlbumCards'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import type { SpeakerAlbum } from '@/lib/gallery/folders'

function photo(n: number, tagged = false): GalleryImageWithSpeakers {
  return {
    _id: `gal${n}`,
    _rev: 'r1',
    _createdAt: '2025-06-12T10:00:00Z',
    _updatedAt: '2025-06-12T10:00:00Z',
    photographer: 'Olav Nordmann',
    date: '2025-06-12',
    location: 'Grieghallen, Bergen',
    featured: false,
    image: {
      _type: 'image',
      asset: {
        _ref: `image-gal${n}x000000000000000000000000000000-1920x1080-jpg`,
        _type: 'reference',
      },
    },
    speakers: tagged
      ? [
          {
            _id: 'speaker-storybook',
            name: 'Storybook User',
            slug: 'storybook',
          },
        ]
      : [],
  } as GalleryImageWithSpeakers
}

const albums: SpeakerAlbum[] = [
  {
    _id: 'day1',
    name: 'Day 1',
    visibility: 'public',
    photoCount: 214,
    cover: photo(1),
  },
  {
    _id: 'dinner',
    name: 'Speaker dinner',
    visibility: 'speakers',
    photoCount: 38,
    cover: photo(2),
  },
  {
    _id: 'headshots',
    name: 'Headshots',
    visibility: 'tagged',
    photoCount: 3,
    cover: photo(3, true),
  },
  {
    _id: 'empty',
    name: 'Day 2',
    visibility: 'public',
    photoCount: 0,
    cover: null,
  },
  {
    _id: 'none',
    name: null,
    visibility: 'public',
    photoCount: 12,
    cover: photo(4),
  },
]

const handlers = [
  http.get('https://cdn.sanity.io/images/*', ({ request }) => {
    const n = Number(/gal(\d+)/.exec(new URL(request.url).pathname)?.[1] ?? 1)
    const hue = (n * 47) % 360
    return new HttpResponse(
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl(${hue} 40% 35%)"/><text x="50%" y="50%" fill="white" font-family="sans-serif" font-size="32" text-anchor="middle" dominant-baseline="middle">Photo ${n}</text></svg>`,
      { headers: { 'Content-Type': 'image/svg+xml' } },
    )
  }),
  http.post('/api/trpc/gallery.untagSelf', () =>
    HttpResponse.json({ result: { data: { success: true } } }),
  ),
]

/** Pages of 4 photos, so "Load more" shows without a real API. */
function Paged(props: Partial<React.ComponentProps<typeof SpeakerAlbumCards>>) {
  const [photos, setPhotos] = useState<Record<string, SpeakerAlbumPhotos>>({})
  const page = (id: string, from: number) => {
    const total = albums.find((a) => a._id === id)?.photoCount ?? 0
    const to = Math.min(from + 4, total)
    const tagged = id === 'headshots'
    setPhotos((p) => ({
      ...p,
      [id]: {
        images: [
          ...(p[id]?.images ?? []),
          ...Array.from({ length: to - from }, (_, i) =>
            photo(from + i + 1, tagged),
          ),
        ],
        hasMore: to < total,
      },
    }))
  }
  return (
    <SpeakerAlbumCards
      albums={albums}
      conferenceName="Cloud Native Days Norway 2025"
      photos={photos}
      onOpenAlbum={(id) => !photos[id] && page(id, 0)}
      onLoadMore={(id) => page(id, photos[id]?.images.length ?? 0)}
      {...props}
    />
  )
}

const meta = {
  title: 'Systems/Speakers/SpeakerAlbumCards',
  component: SpeakerAlbumCards,
  parameters: { msw: { handlers } },
  args: {
    albums,
    conferenceName: 'Cloud Native Days Norway 2025',
    photos: {},
    onOpenAlbum: fn(),
    onLoadMore: fn(),
  },
  render: (args) => (
    <div className="max-w-2xl p-4">
      <Paged albums={args.albums} conferenceName={args.conferenceName} />
    </div>
  ),
} satisfies Meta<typeof SpeakerAlbumCards>

export default meta
type Story = StoryObj<typeof meta>

/** Albums with photos; the empty "Day 2" album is hidden. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement)
    await expect(c.queryByText('Day 2')).toBeNull()
    await expect(c.getByText('Other photos')).toBeInTheDocument()
  },
}

export const Dark: Story = { globals: { theme: 'dark' } }

export const Mobile: Story = {
  parameters: { viewport: { defaultViewport: 'mobile1' } },
}

export const MobileDark: Story = {
  globals: { theme: 'dark' },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
}

/** Opens the Headshots album and asks to remove the tag. */
export const OpenHeadshotsRemoveMe: Story = {
  parameters: { layout: 'fullscreen' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement)
    await userEvent.click(c.getByRole('button', { name: /Headshots/ }))
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await body.findByRole('button', { name: /Remove Me/ }),
    )
    await expect(body.getByText(/cannot be re-tagged/)).toBeInTheDocument()
  },
}

/** Day 1 opened: 4 of 214 loaded, "Load more" at the end of the strip. */
export const OpenPagedAlbum: Story = {
  parameters: { layout: 'fullscreen' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement)
    await userEvent.click(c.getByRole('button', { name: /Day 1/ }))
    const body = within(canvasElement.ownerDocument.body)
    await expect(await body.findByText(/1 of 214/)).toBeInTheDocument()
    await expect(
      body.getByRole('link', { name: /Download/ }),
    ).toBeInTheDocument()
  },
}

export const Empty: Story = {
  render: (args) => (
    <div className="max-w-2xl p-4">
      <SpeakerAlbumCards {...args} albums={[albums[3]]} />
    </div>
  ),
}

export const LoadError: Story = {
  render: (args) => (
    <div className="max-w-2xl p-4">
      <SpeakerAlbumCards {...args} error="boom" onRetry={fn()} />
    </div>
  ),
}

/** An album emptied by untagging: an empty message, not a load error. */
export const AlbumEmptied: Story = {
  render: (args) => (
    <div className="max-w-2xl p-4">
      <SpeakerAlbumCards
        {...args}
        photos={{ day1: { images: [], hasMore: false } }}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement)
    await userEvent.click(c.getByRole('button', { name: /Day 1/ }))
    await expect(c.getByText('No photos here any more.')).toBeInTheDocument()
  },
}

export const AlbumEmptiedMobileDark: Story = {
  ...AlbumEmptied,
  globals: { theme: 'dark' },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
}
