/**
 * @vitest-environment jsdom
 *
 * Album wiring of the gallery admin page (#2265): an unknown `?album=` never
 * lists or uploads, a previous edition shows no write control, a selection
 * never survives an album change, and a move that opens photos asks first.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { NotificationProvider } from '@/components/admin/NotificationProvider'

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(),
  push: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: nav.push }),
  usePathname: () => '/admin/marketing/gallery',
}))

const m = vi.hoisted(() => ({
  listOpts: [] as { enabled?: boolean }[],
  listInputs: [] as { offset?: number }[],
  count: undefined as number | undefined,
  albumsError: undefined as unknown,
  albums: undefined as unknown,
  move: vi.fn(),
  featureBulk: vi.fn(),
  images: [] as unknown[],
}))

vi.mock('@/lib/trpc/client', () => {
  const mutation = (fn?: (...a: unknown[]) => void) => ({
    useMutation: () => ({
      mutate: fn ?? vi.fn(),
      mutateAsync: vi.fn(),
    }),
  })
  const invalidate = { invalidate: vi.fn() }
  return {
    api: {
      useUtils: () => ({
        gallery: {
          admin: { list: invalidate, count: invalidate },
          folders: { list: invalidate },
        },
      }),
      speaker: {
        admin: { search: { useQuery: () => ({ data: undefined }) } },
      },
      gallery: {
        admin: {
          editions: {
            useQuery: () => ({
              data: {
                current: { _id: 'conf-2026', title: 'CND 2026' },
                previous: [
                  {
                    _id: 'conf-2025',
                    title: 'CND 2025',
                    startDate: '2025-10-01',
                    endDate: '2025-10-02',
                  },
                ],
              },
            }),
          },
          list: {
            useQuery: (
              input: { offset?: number },
              opts: { enabled?: boolean },
            ) => {
              m.listOpts.push(opts)
              m.listInputs.push(input)
              return {
                data: opts.enabled === false ? undefined : m.images,
                isLoading: false,
                refetch: vi.fn(),
              }
            },
          },
          count: {
            useQuery: () => ({
              data: m.count ?? m.images.length,
              refetch: vi.fn(),
            }),
          },
          delete: mutation(),
          toggleFeatured: mutation(),
          update: mutation(),
          tagBulk: mutation(),
          move: mutation((...a) => m.move(...a)),
          setFeaturedBulk: mutation((...a) => m.featureBulk(...a)),
        },
        folders: {
          list: {
            useQuery: () => ({
              data: m.albumsError ? undefined : m.albums,
              error: m.albumsError,
              refetch: vi.fn(),
            }),
          },
          create: mutation(),
          update: mutation(),
          delete: mutation(),
        },
      },
    },
  }
})

import GalleryPageClient from './client'

const ALBUMS = {
  folders: [
    {
      _id: 'f-day1',
      _createdAt: '2026-01-01',
      name: 'Day 1',
      visibility: 'public',
      photoCount: 1,
    },
    {
      _id: 'f-dinner',
      _createdAt: '2026-01-02',
      name: 'Speaker dinner',
      visibility: 'speakers',
      photoCount: 1,
    },
  ],
  unfiledCount: 0,
}

const photo = (id: string, folder: unknown, featured = false) => ({
  _id: id,
  _rev: 'r',
  _createdAt: '2026-10-28T14:30:00Z',
  _updatedAt: '2026-10-28T14:30:00Z',
  photographer: 'Olav',
  date: '2026-10-28T14:30:00Z',
  location: 'Bergen',
  featured,
  image: {
    _type: 'image',
    asset: { _ref: 'image-a-10x10-jpg', _type: 'reference' },
  },
  imageAlt: `Photo ${id}`,
  speakers: [],
  folder,
})

const renderPage = () =>
  render(
    <NotificationProvider>
      <GalleryPageClient />
    </NotificationProvider>,
  )

beforeEach(() => {
  nav.params = new URLSearchParams()
  nav.push.mockClear()
  m.listOpts.length = 0
  m.listInputs.length = 0
  m.count = undefined
  m.albumsError = undefined
  m.albums = ALBUMS
  m.move.mockReset()
  m.featureBulk.mockReset()
  m.images = [
    photo('p1', {
      _id: 'f-dinner',
      name: 'Speaker dinner',
      visibility: 'speakers',
    }),
    photo(
      'p2',
      { _id: 'f-dinner', name: 'Speaker dinner', visibility: 'speakers' },
      true,
    ),
  ]
})

describe('gallery admin albums (#2265)', () => {
  it('an unknown ?album= lists nothing and blocks upload', () => {
    nav.params = new URLSearchParams('album=f-other-edition')
    renderPage()
    expect(m.listOpts.at(-1)?.enabled).toBe(false)
    expect(
      screen.getByText(/Album not found\. Choose another album/),
    ).toBeTruthy()
    const select = document.getElementById('upload-album') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(select.getAttribute('aria-invalid')).toBe('true')
  })

  it('upload waits for the album list: no default is picked without it', () => {
    m.albums = undefined
    renderPage()
    expect(screen.queryByLabelText('Upload images')).toBeNull()
    expect(screen.getByText('Loading albums…')).toBeTruthy()
  })

  it('a previous edition shows no write control', () => {
    nav.params = new URLSearchParams('edition=conf-2025')
    renderPage()
    expect(screen.queryByText('Manage albums')).toBeNull()
    expect(screen.queryByLabelText('Upload images')).toBeNull()
    expect(screen.queryByLabelText(/^Select /)).toBeNull()
    expect(screen.queryByText('Select All')).toBeNull()
  })

  it('an album change drops the selection', () => {
    renderPage()
    fireEvent.click(screen.getByLabelText('Select Photo p1'))
    expect(screen.getByText('1 selected on this page')).toBeTruthy()
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /^Day 1,/ }))
    })
    expect(screen.queryByText('1 selected on this page')).toBeNull()
  })

  it('moving private photos to a public album asks first and names the homepage', () => {
    renderPage()
    fireEvent.click(screen.getByText('Select All'))
    fireEvent.click(screen.getByText('Move to album…'))
    fireEvent.change(screen.getByLabelText('Album'), {
      target: { value: 'f-day1' },
    })
    expect(
      screen.getByText(
        /2 photos become visible to everyone on the public site\. 1 of them is featured/,
      ),
    ).toBeTruthy()
    expect(m.move).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Move and publish'))
    expect(m.move).toHaveBeenCalledWith({
      ids: ['p1', 'p2'],
      folder: 'f-day1',
    })
  })

  it('a failed album list says so and keeps upload closed', () => {
    m.albumsError = { message: 'boom' }
    nav.params = new URLSearchParams('album=f-day1')
    renderPage()
    expect(screen.queryByText('Loading albums…')).toBeNull()
    expect(screen.getByText(/upload is unavailable/)).toBeTruthy()
    expect(screen.queryByLabelText('Upload images')).toBeNull()
    expect(screen.getByText(/Albums could not be loaded\. boom/)).toBeTruthy()
  })

  it('an album filter waits for the album list with a spinner, not an empty state', () => {
    m.albums = undefined
    nav.params = new URLSearchParams('album=f-day1')
    renderPage()
    expect(screen.queryByText('No matching images')).toBeNull()
    // The upload card and the photo list both wait for the album list.
    expect(screen.getAllByText('Loading albums…')).toHaveLength(2)
  })

  it('a page change drops the selection', () => {
    m.count = 120
    renderPage()
    fireEvent.click(screen.getByLabelText('Select Photo p1'))
    expect(screen.getByText('1 selected on this page')).toBeTruthy()
    fireEvent.click(screen.getAllByText('Next')[0])
    expect(screen.queryByText('1 selected on this page')).toBeNull()
  })

  it('a shrunken result set lands on the new last page', () => {
    m.count = 120
    const { rerender } = renderPage()
    fireEvent.click(screen.getByRole('button', { name: '3' }))
    expect(m.listInputs.at(-1)?.offset).toBe(100)
    m.count = 50
    rerender(
      <NotificationProvider>
        <GalleryPageClient />
      </NotificationProvider>,
    )
    expect(m.listInputs.at(-1)?.offset).toBe(0)
  })
})
