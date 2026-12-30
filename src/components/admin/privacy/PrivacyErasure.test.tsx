/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { sharedSpeakerPreview } from './fixtures'
import { PrivacyErasure } from './PrivacyErasure'

vi.mock('@/lib/trpc/client', () => ({
  api: {
    privacy: {
      preview: {
        useMutation: () => ({
          data: sharedSpeakerPreview,
          variables: { email: sharedSpeakerPreview.email },
          isPending: false,
          error: null,
          mutate: vi.fn(),
        }),
      },
    },
  },
}))

afterEach(() => vi.unstubAllGlobals())

async function eraseAnswering(answer: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(answer))
  const { container, unmount } = render(
    <QueryClientProvider client={new QueryClient()}>
      <PrivacyErasure />
    </QueryClientProvider>,
  )
  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: sharedSpeakerPreview.email },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Erase' }))
  await screen.findByText(/No answer from the server|Refused: own words/)
  const text = container.textContent ?? ''
  unmount()
  return text
}

it('says the outcome is unknown when our server gave no answer', async () => {
  const unknown = 'The person may or may not be erased.'
  for (const answer of [
    async () => {
      throw new TypeError('Failed to fetch')
    },
    async () => new Response('FUNCTION_INVOCATION_TIMEOUT', { status: 504 }),
    async () => Response.json({ error: { code: '504' } }, { status: 504 }),
    async () => new Response('', { status: 200 }),
  ]) {
    expect(await eraseAnswering(answer)).toContain(unknown)
  }
})

it("shows the server's own words when it did answer", async () => {
  const text = await eraseAnswering(async () =>
    Response.json({ error: 'Refused: own words' }, { status: 400 }),
  )
  expect(text).toContain('Refused: own words')
  expect(text).not.toContain('may or may not')
})
