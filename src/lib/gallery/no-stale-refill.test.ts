/**
 * @vitest-environment node
 *
 * Public speaker reads that carry gallery photos must ask APICDN for a fresh
 * answer (#2263): both are re-cached for hours, so a stale refill would keep
 * a photo that just became private on the public speaker page.
 */
import { describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({
  fetchMock: vi.fn<(...args: unknown[]) => Promise<null>>(async () => null),
}))
vi.mock('@/lib/sanity/client', () => ({
  clientReadCached: { fetch: fetchMock },
  clientReadUncached: { fetch: fetchMock },
  clientWrite: { fetch: fetchMock },
}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))

import { getPublicSpeaker } from '@/lib/speaker/sanity'
import { SanityProgramSource } from '../../../services/program/src/data/source'

describe('noStale on public speaker reads', () => {
  it('getPublicSpeaker (site)', async () => {
    await getPublicSpeaker('conf-1', 'ada')
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('"galleryImages"'),
      expect.anything(),
      expect.objectContaining({ cacheMode: 'noStale' }),
    )
  })

  it('speakerBySlug (program subgraph)', async () => {
    const fetch = vi.fn(async () => null)
    await new SanityProgramSource({ fetch } as never).speakerBySlug(
      { conferenceId: 'conf-1' } as never,
      'ada',
    )
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.anything(), {
      cacheMode: 'noStale',
    })
  })
})
