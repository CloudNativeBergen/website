/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useImageCarousel } from './useImageCarousel'

describe('useImageCarousel', () => {
  it('index is 0, not -1, when images arrive after mounting empty', () => {
    const { result, rerender } = renderHook(
      ({ totalImages }) => useImageCarousel({ totalImages }),
      { initialProps: { totalImages: 0 } },
    )
    expect(result.current.currentIndex).toBeGreaterThanOrEqual(0)
    rerender({ totalImages: 2 })
    expect(result.current.currentIndex).toBe(0)
  })

  it('clamps into range when the list shrinks', () => {
    const { result, rerender } = renderHook(
      ({ totalImages }) => useImageCarousel({ totalImages, initialIndex: 2 }),
      { initialProps: { totalImages: 3 } },
    )
    rerender({ totalImages: 2 })
    expect(result.current.currentIndex).toBe(1)
  })
})
