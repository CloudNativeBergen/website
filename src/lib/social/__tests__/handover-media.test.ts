import { describe, expect, it, vi } from 'vitest'
import { withMediaCheck } from '../handover-media'
import { TAG_RECHECK_TIMEOUT_MS } from '../publish-engine'
import type { SocialVariantEditorData } from '../types'

const ASSET = 'image-abc-2000x1000-jpg'

function data(
  status: SocialVariantEditorData['variant']['status'],
  sources: string[] = ['att-1'],
): SocialVariantEditorData {
  return {
    variant: {
      _id: 'v1',
      status,
      attachments: sources.map((source) => ({
        source,
        crop: null,
        altOverride: null,
      })),
    } as SocialVariantEditorData['variant'],
    post: {
      attachments: [
        {
          _key: 'att-1',
          assetId: ASSET,
          width: 2000,
          height: 1000,
          hotspot: null,
          crop: null,
          alt: '',
        },
      ],
      defaultScheduledAt: null,
    },
    conferenceDomains: [],
    postedLink: null,
  }
}

const store = (impl: () => Promise<ReadonlySet<string>>) => ({
  privateAlbumAssets: vi.fn(impl),
})

describe('withMediaCheck (#2273)', () => {
  it('holds the photos when one is now in a private album', async () => {
    const s = store(async () => new Set([ASSET]))
    const out = await withMediaCheck(data('awaiting-manual'), 'org', 'conf', s)
    expect(out.mediaCheck).toEqual({ held: true })
    expect(s.privateAlbumAssets).toHaveBeenCalledWith('org', 'conf', [ASSET])
  })

  it('a failed read hands over no photo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = store(async () => {
      throw new Error('sanity down')
    })
    const out = await withMediaCheck(data('failed'), 'org', 'conf', s)
    expect(out.mediaCheck).toEqual({ unavailable: true })
  })

  it('a read that hangs past the bound hands over no photo', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const s = store(() => new Promise(() => {}))
      const out = withMediaCheck(data('awaiting-manual'), 'org', 'conf', s)
      await vi.advanceTimersByTimeAsync(TAG_RECHECK_TIMEOUT_MS)
      expect((await out).mediaCheck).toEqual({ unavailable: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('photos still public may go', async () => {
    const s = store(async () => new Set())
    const out = await withMediaCheck(data('awaiting-manual'), null, 'conf', s)
    expect(out.mediaCheck).toBeNull()
  })

  it('a post not handed over is not checked', async () => {
    const s = store(async () => new Set([ASSET]))
    const out = await withMediaCheck(data('published'), 'org', 'conf', s)
    expect(out.mediaCheck).toBeUndefined()
    expect(s.privateAlbumAssets).not.toHaveBeenCalled()
  })
})
