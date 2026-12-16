import { describe, expect, it } from 'vitest'
import { manualBodyFor, mediaCheckFor } from './useFreshManualCheck'

const answer = (status: string, mediaCheck?: unknown) =>
  ({
    data: { variant: { status }, mediaCheck },
    error: null,
    isFetching: false,
  }) as unknown as Parameters<typeof mediaCheckFor>[0]

describe('mediaCheckFor (#2273): fail closed', () => {
  it('an answer without the check hands over no photo', () => {
    expect(mediaCheckFor(answer('awaiting-manual'))).toEqual({
      unavailable: true,
    })
  })
  it('a failed request hands over no photo', () => {
    expect(
      mediaCheckFor({
        data: undefined,
        error: new Error('x'),
        isFetching: false,
      } as unknown as Parameters<typeof mediaCheckFor>[0]),
    ).toEqual({ unavailable: true })
  })
  it('a clean answer lets the photos go', () => {
    expect(mediaCheckFor(answer('awaiting-manual', null))).toBeNull()
  })
  it('a held answer holds them', () => {
    expect(mediaCheckFor(answer('failed', { held: true }))).toEqual({
      held: true,
    })
  })
  it('a failed refetch over a clean answer hands over no photo', () => {
    expect(
      mediaCheckFor({
        ...answer('awaiting-manual', null),
        error: new Error('x'),
      } as unknown as Parameters<typeof mediaCheckFor>[0]),
    ).toEqual({ unavailable: true })
  })
  it('an answer for a post no longer handed over ran no check', () => {
    expect(mediaCheckFor(answer('scheduled'))).toEqual({ checking: true })
  })
})

describe('manualBodyFor (#2278): fail closed', () => {
  it('a failed refetch over a checked body offers no text', () => {
    expect(
      manualBodyFor({
        data: {
          variant: { status: 'awaiting-manual', platform: 'bluesky' },
          manualBody: { body: 'old' },
        },
        error: new Error('x'),
        isFetching: false,
      } as unknown as Parameters<typeof manualBodyFor>[0]),
    ).toEqual({ manualBody: { unavailable: true }, moved: false })
  })
})
