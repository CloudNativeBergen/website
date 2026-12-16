/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const { useQuery } = vi.hoisted(() => ({
  useQuery: vi.fn((...args: unknown[]) => args && {}),
}))
vi.mock('@/lib/trpc/client', () => ({
  api: { social: { getVariantEditor: { useQuery } } },
}))

import { useFreshManualCheck } from './useFreshManualCheck'

describe('useFreshManualCheck (#2278)', () => {
  it('re-checks when the tab regains focus', () => {
    renderHook(() => useFreshManualCheck('v1'))
    expect(useQuery.mock.calls[0][1]).toMatchObject({
      refetchOnWindowFocus: 'always',
    })
  })
})
