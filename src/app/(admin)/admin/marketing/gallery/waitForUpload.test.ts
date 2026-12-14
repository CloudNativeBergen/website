import { describe, expect, it, vi } from 'vitest'
import { waitForUpload } from './waitForUpload'

describe('waitForUpload', () => {
  it('stops once the total count has grown by the uploaded number', async () => {
    // A full page stays 50 long; only the total shows the new photos.
    const fetchTotal = vi
      .fn()
      .mockResolvedValueOnce(120)
      .mockResolvedValueOnce(123)
    await expect(
      waitForUpload({ startTotal: 120, uploaded: 3, fetchTotal, delayMs: 0 }),
    ).resolves.toBe(true)
    expect(fetchTotal).toHaveBeenCalledTimes(2)
  })

  it('gives up after maxAttempts when the total never grows', async () => {
    const fetchTotal = vi.fn().mockResolvedValue(120)
    await expect(
      waitForUpload({
        startTotal: 120,
        uploaded: 3,
        fetchTotal,
        delayMs: 0,
        maxAttempts: 4,
      }),
    ).resolves.toBe(false)
    expect(fetchTotal).toHaveBeenCalledTimes(4)
  })
})
