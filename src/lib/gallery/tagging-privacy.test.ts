import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchMock = vi.fn()
const commitMock = vi.fn()
const publishMock = vi.fn()

const txPatchMock = vi.fn()
const txCommitMock = vi.fn()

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
    transaction: () => ({
      patch: (...args: unknown[]) => txPatchMock(...args),
      commit: () => txCommitMock(),
    }),
  },
}))

vi.mock('./events', () => ({
  publishSpeakerTaggedEvent: (...args: unknown[]) => publishMock(...args),
}))

import { updateGalleryImage, bulkTagGalleryImages } from './sanity'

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
      { taggedBy: 'sp-actor', sendEmail: true },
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

describe('bulkTagGalleryImages', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    txCommitMock.mockResolvedValue({})
  })

  it('notifies each newly tagged speaker at most once across the batch and respects per-image opt-outs', async () => {
    // 1st fetch: docs in batch
    fetchMock.mockResolvedValueOnce([
      {
        _id: 'img-1',
        _rev: 'r1',
        speakers: [{ _ref: 'sp-existing' }],
        untaggedSpeakers: [{ _ref: 'sp-opted-out' }],
      },
      {
        _id: 'img-2',
        _rev: 'r2',
        speakers: [],
        untaggedSpeakers: [],
      },
    ])
    // Subsequent fetches: getGalleryImage for representative images
    fetchMock.mockResolvedValueOnce({ _id: 'img-1', speakers: [] })
    fetchMock.mockResolvedValueOnce({ _id: 'img-2', speakers: [] })

    const res = await bulkTagGalleryImages(
      ['img-1', 'img-2'],
      {
        speakers: ['sp-existing', 'sp-opted-out', 'sp-new'],
        notifySpeakers: true,
      },
      'conf-1',
      'sp-actor',
    )

    expect(res).toEqual({ updated: 2, blockedSpeakers: 1 })
    expect(txCommitMock).toHaveBeenCalledTimes(1)
    // sp-new is newly tagged on img-1 (notified once, not twice for img-2)
    // sp-existing is newly tagged on img-2; sp-opted-out is newly tagged on img-2 (not img-1)
    expect(publishMock).toHaveBeenCalledTimes(2)
    expect(publishMock).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'img-1' }),
      ['sp-new'],
      { taggedBy: 'sp-actor', sendEmail: true },
    )
    expect(publishMock).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'img-2' }),
      ['sp-existing', 'sp-opted-out'],
      { taggedBy: 'sp-actor', sendEmail: true },
    )
  })
})
