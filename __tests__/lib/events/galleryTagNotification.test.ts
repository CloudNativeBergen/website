import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { GallerySpeakerTaggedEvent } from '@/lib/events/types'
import type { Conference } from '@/lib/conference/types'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import type { Speaker } from '@/lib/speaker/types'

const fetchMock = vi.fn()
const sendEmailMock = vi.fn()

vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: {
    fetch: (...args: unknown[]) => fetchMock(...args),
  },
}))

vi.mock('@/lib/email/gallery', () => ({
  sendGalleryTagEmail: (...args: unknown[]) => sendEmailMock(...args),
}))

import { handleGalleryTagNotification } from '@/lib/events/handlers/galleryTagNotification'

function makeEvent(
  overrides: Partial<GallerySpeakerTaggedEvent['metadata']> = {},
): GallerySpeakerTaggedEvent {
  return {
    eventType: 'gallery.speaker.tagged',
    timestamp: new Date('2026-10-01T12:00:00Z'),
    image: { _id: 'img-2' } as GalleryImageWithSpeakers,
    conference: { _id: 'conf-1', title: 'CND 2026' } as Conference,
    speakers: [
      { _id: 'sp-first', name: 'First', email: 'first@example.com' } as Speaker,
      {
        _id: 'sp-repeat',
        name: 'Repeat',
        email: 'repeat@example.com',
      } as Speaker,
    ],
    metadata: {
      domain: 'cnd.no',
      ...overrides,
    },
  }
}

describe('handleGalleryTagNotification', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    sendEmailMock.mockResolvedValue({ success: true, emailId: 'e-1' })
  })

  it('skips email completely when metadata.sendEmail is false', async () => {
    await handleGalleryTagNotification(makeEvent({ sendEmail: false }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('skips repeat emails for speakers already tagged in another photo of the same conference', async () => {
    fetchMock.mockResolvedValueOnce(['sp-repeat'])

    await handleGalleryTagNotification(makeEvent({ sendEmail: true }))

    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        speaker: expect.objectContaining({ _id: 'sp-first' }),
      }),
    )
  })
})
