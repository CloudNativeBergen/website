/**
 * @vitest-environment jsdom
 *
 * URL ↔ filter sync of the gallery filter bar (#1191). A deep link applies
 * its filters on mount, and navigating BACK to the bare page (no query at
 * all) restores "no filters" — the previous edition must not stay selected
 * behind an empty URL.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act } from '@testing-library/react'
import { useState, useCallback } from 'react'

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(),
  push: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: nav.push }),
  usePathname: () => '/admin/marketing/gallery',
}))
vi.mock('@/lib/trpc/client', () => ({
  api: {
    speaker: { admin: { search: { useQuery: () => ({ data: undefined }) } } },
  },
}))

import {
  GalleryFilters,
  hasGalleryFilters,
  type GalleryFilterValues,
} from './GalleryFilters'

const EDITIONS = {
  current: { _id: 'conf-2026', title: 'CND 2026' },
  previous: [
    {
      _id: 'conf-2025',
      title: 'CND 2025',
      startDate: '2025-10-01',
      endDate: '2025-10-02',
    },
  ],
}

const seen: GalleryFilterValues[] = []
function Page() {
  const [filters, setFilters] = useState<GalleryFilterValues>({})
  const onChange = useCallback((next: GalleryFilterValues) => {
    seen.push(next)
    setFilters(next)
  }, [])
  return (
    <GalleryFilters
      filters={filters}
      editions={EDITIONS}
      onFiltersChange={onChange}
    />
  )
}

beforeEach(() => {
  seen.length = 0
  nav.push.mockClear()
  nav.params = new URLSearchParams('edition=conf-2025')
})

describe('GalleryFilters URL sync (#1191)', () => {
  it('applies a deep-linked edition on mount and pushes nothing', () => {
    const { container } = render(<Page />)
    expect(seen.at(-1)).toMatchObject({ edition: 'conf-2025' })
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Edition"]',
    )
    expect(select?.value).toBe('conf-2025')
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('navigating BACK to the bare URL restores the current edition', () => {
    const { container, rerender } = render(<Page />)
    expect(seen.at(-1)).toMatchObject({ edition: 'conf-2025' })

    act(() => {
      nav.params = new URLSearchParams()
    })
    rerender(<Page />)

    expect(seen.at(-1)).toEqual({
      edition: undefined,
      featured: undefined,
      speakerId: undefined,
      dateFrom: undefined,
      dateTo: undefined,
      photographerSearch: undefined,
      locationSearch: undefined,
      album: undefined,
    })
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Edition"]',
    )
    expect(select?.value).toBe('conf-2026')
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('applies a deep-linked album and keeps it in the URL it builds', () => {
    nav.params = new URLSearchParams('album=f-day1')
    const { getByLabelText } = render(<Page />)
    expect(seen.at(-1)).toMatchObject({ album: 'f-day1' })
    act(() => {
      ;(getByLabelText('Featured filter') as HTMLSelectElement).value =
        'featured'
      getByLabelText('Featured filter').dispatchEvent(
        new Event('change', { bubbles: true }),
      )
    })
    expect(nav.push).toHaveBeenLastCalledWith(
      '/admin/marketing/gallery?featured=true&album=f-day1',
    )
  })

  it('changing edition clears the album', () => {
    nav.params = new URLSearchParams('edition=conf-2025&album=f-old')
    const { container } = render(<Page />)
    expect(seen.at(-1)).toMatchObject({ album: 'f-old' })
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Edition"]',
    )!
    act(() => {
      select.value = 'conf-2026'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(seen.at(-1)?.album).toBeUndefined()
    expect(nav.push).toHaveBeenLastCalledWith('/admin/marketing/gallery')
  })

  it('Clear removes the album', () => {
    nav.params = new URLSearchParams('album=none')
    const { getAllByLabelText } = render(<Page />)
    act(() => {
      getAllByLabelText('Clear all filters')[0].click()
    })
    expect(seen.at(-1)?.album).toBeUndefined()
    expect(nav.push).toHaveBeenLastCalledWith('/admin/marketing/gallery')
  })

  it('hasGalleryFilters counts an album', () => {
    expect(hasGalleryFilters({ album: 'none' })).toBe(true)
  })
})
