import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchMock = vi.fn()
const commitMock = vi.fn()
const publishMock = vi.fn()

vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: {
    fetch: (...args: unknown[]) => fetchMock(...args),
  },
  clientReadCached: {
    fetch: (...args: unknown[]) => fetchMock(...args),
  },
  clientWrite: {
    patch: () => ({
      ifRevisionId: () => ({
        set: () => ({
          unset: () => ({
            commit: () => commitMock(),
          }),
        }),
      }),
    }),
  },
}))

vi.mock('./events', () => ({
  publishSpeakerTaggedEvent: (...args: unknown[]) => publishMock(...args),
}))

import { updateGalleryImage } from './sanity'

describe('updateGalleryImage tagging privacy', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    commitMock.mockResolvedValue({ _id: 'img-1' })
  })

  it('never notifies speakers who previously untagged themselves and forwards actorId', async () => {
    // 1st fetch: original speakers + untaggedSpeakers
    fetchMock.mockResolvedValueOnce({
      speakers: [{ _ref: 'sp-existing' }],
      untaggedSpeakers: [{ _ref: 'sp-opted-out' }],
    })
    // 2nd fetch: getGalleryImage after patch
    fetchMock.mockResolvedValueOnce({
      _id: 'img-1',
      speakers: [
        { _id: 'sp-existing', name: 'Existing', slug: 'existing' },
        { _id: 'sp-new', name: 'New', slug: 'new' },
      ],
    })

    await updateGalleryImage(
      'img-1',
      {
        speakers: ['sp-existing', 'sp-opted-out', 'sp-new'],
        notifySpeakers: true,
      },
      'conf-1',
      'rev-1',
      'sp-actor',
    )

    expect(publishMock).toHaveBeenCalledTimes(1)
    expect(publishMock).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'img-1' }),
      ['sp-new'],
      'sp-actor',
    )
  })

  it('does not publish any event when all newly requested speakers opted out', async () => {
    fetchMock.mockResolvedValueOnce({
      speakers: [],
      untaggedSpeakers: [{ _ref: 'sp-opted-out' }],
    })
    fetchMock.mockResolvedValueOnce({
      _id: 'img-1',
      speakers: [],
    })

    await updateGalleryImage(
      'img-1',
      {
        speakers: ['sp-opted-out'],
        notifySpeakers: true,
      },
      'conf-1',
      'rev-1',
      'sp-actor',
    )

    expect(publishMock).not.toHaveBeenCalled()
  })
})
