/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  render,
  fireEvent,
  cleanup,
  screen,
  waitFor,
} from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SpeakerManagementModal } from '@/components/admin/SpeakerManagementModal'
import type { Speaker } from '@/lib/speaker/types'

const { updateAsync, emailAsync, onErrors, lock } = vi.hoisted(() => ({
  lock: { locked: false, failed: false, refetch: vi.fn() },
  updateAsync: vi.fn(),
  emailAsync: vi.fn(),
  onErrors: {} as Record<string, (e: Error) => void>,
}))

// mutateAsync rejects AND calls the hook-level onError, as TanStack does.
const { mutation } = vi.hoisted(() => ({
  mutation:
    (name: string, fn: (input: unknown) => unknown) =>
    (opts: { onError?: (e: Error) => void }) => {
      if (opts?.onError) onErrors[name] = opts.onError
      return {
        isPending: false,
        mutate: vi.fn(),
        mutateAsync: async (input: unknown) => {
          try {
            return await fn(input)
          } catch (e) {
            onErrors[name]?.(e as Error)
            throw e
          }
        },
      }
    },
}))

vi.mock('@/components/cfp/SpeakerDetailsForm', () => ({
  SpeakerDetailsForm: () => null,
}))
vi.mock('@/components/photo-wall/talk/TalkPhotosOptOutSwitch', () => ({
  TalkPhotosOptOutSwitch: () => null,
}))
vi.mock('@/lib/speaker/validation', () => ({
  validateSpeakerForAdmin: () => ({}),
}))
vi.mock('@/hooks/useSpeakerImageUpload', () => ({
  useSpeakerImageUpload: () => ({ uploadImage: vi.fn(), isUploading: false }),
}))

vi.mock('@/lib/trpc/client', () => ({
  api: {
    speaker: {
      admin: {
        profileLock: {
          useQuery: () => ({
            data: lock.failed ? undefined : { locked: lock.locked },
            isLoading: false,
            isError: lock.failed,
            refetch: lock.refetch,
          }),
        },
        create: { useMutation: mutation('create', vi.fn()) },
        update: { useMutation: mutation('update', updateAsync) },
        updateEmail: { useMutation: mutation('email', emailAsync) },
      },
    },
  },
}))

const speaker = {
  _id: 'sp-1',
  name: 'Ada',
  email: 'old@example.com',
} as unknown as Speaker

function setup() {
  const queryClient = new QueryClient()
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const onClose = vi.fn()
  const onSpeakerUpdated = vi.fn()
  render(
    <QueryClientProvider client={queryClient}>
      <SpeakerManagementModal
        isOpen
        onClose={onClose}
        editingSpeaker={speaker}
        onSpeakerUpdated={onSpeakerUpdated}
      />
    </QueryClientProvider>,
  )
  fireEvent.change(screen.getByLabelText(/Email Address/), {
    target: { value: 'new@example.com' },
  })
  fireEvent.submit(screen.getByLabelText(/Email Address/).closest('form')!)
  return { invalidate, onClose, onSpeakerUpdated }
}

afterEach(() => {
  cleanup()
  updateAsync.mockReset()
  emailAsync.mockReset()
  lock.locked = false
  lock.failed = false
  lock.refetch.mockReset()
})

describe('SpeakerManagementModal email change', () => {
  it('waits for the email update, then invalidates and closes', async () => {
    updateAsync.mockResolvedValue(speaker)
    emailAsync.mockResolvedValue({})
    const { invalidate, onClose, onSpeakerUpdated } = setup()

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(emailAsync).toHaveBeenCalledWith({
      id: 'sp-1',
      email: 'new@example.com',
    })
    expect(invalidate).toHaveBeenCalled()
    expect(onSpeakerUpdated).toHaveBeenCalledWith(speaker)
  })

  it('stays open and shows the error when the email update fails', async () => {
    updateAsync.mockResolvedValue(speaker)
    emailAsync.mockRejectedValue(new Error('Email already in use'))
    const { onClose } = setup()

    expect(await screen.findByText('Email already in use')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('SpeakerManagementModal shared speaker', () => {
  it('explains the lock and sends the opt-outs only', async () => {
    lock.locked = true
    updateAsync.mockResolvedValue(speaker)
    const { onClose } = setup()

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(updateAsync.mock.calls[0][0]).toStrictEqual({
      id: 'sp-1',
      data: { socialTagOptOut: undefined, talkPhotosOptOut: undefined },
    })
    expect(emailAsync).not.toHaveBeenCalled()
    expect(
      screen.getByText(/is also connected to another organization/),
    ).toBeTruthy()
  })

  it('refetches the lock on a refused save, then sends the opt-outs', async () => {
    updateAsync.mockRejectedValueOnce(new Error('Refused'))
    updateAsync.mockResolvedValue(speaker)
    lock.refetch.mockImplementation(() => {
      lock.locked = true
    })
    const { onClose } = setup()
    expect(await screen.findByText('Refused')).toBeTruthy()

    fireEvent.submit(screen.getByLabelText(/Email Address/).closest('form')!)

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(updateAsync.mock.calls[1][0].data).toStrictEqual({
      socialTagOptOut: undefined,
      talkPhotosOptOut: undefined,
    })
  })

  it('does not save when the lock check failed, and offers a retry', async () => {
    lock.failed = true
    updateAsync.mockResolvedValue(speaker)
    setup()

    expect(updateAsync).not.toHaveBeenCalled()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Update Speaker' })
        .disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(lock.refetch).toHaveBeenCalled()
  })
})
