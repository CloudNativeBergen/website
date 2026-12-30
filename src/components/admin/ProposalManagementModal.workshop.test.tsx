/**
 * @vitest-environment jsdom
 *
 * A workshop saved from the admin modal must pass the server's schema with the
 * payload the modal and the shared details form actually build.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from '@testing-library/react'

const createSpy = vi.fn()
const updateSpy = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

vi.mock('@/lib/trpc/client', () => ({
  api: {
    useUtils: () => ({
      proposal: {
        invitation: { list: { fetch: vi.fn().mockResolvedValue([]) } },
      },
    }),
    speaker: {
      admin: {
        list: {
          useQuery: () => ({ data: [], isLoading: false }),
        },
      },
    },
    proposal: {
      admin: {
        create: {
          useMutation: () => ({ mutate: createSpy, isPending: false }),
        },
        update: {
          useMutation: () => ({ mutate: updateSpy, isPending: false }),
        },
      },
      removeCoSpeaker: {
        useMutation: () => ({ mutateAsync: vi.fn() }),
      },
      addCoSpeakerProfile: {
        useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
      },
      invitation: {
        send: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        cancel: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        remind: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        resend: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
    },
  },
}))
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))
vi.mock('./NotificationProvider', () => ({
  useNotification: () => ({ showNotification: vi.fn() }),
}))
// Headless-UI dialog plumbing replaced with a plain container; the modal
// content (including the ConfirmationModal's) renders inline when open.
vi.mock('@/components/ModalShell', () => ({
  ModalShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))
vi.mock('@/components/SpeakerAvatars', () => ({
  SpeakerAvatars: () => null,
}))

import { ProposalManagementModal } from './ProposalManagementModal'
import { ProposalAdminUpdateSchema } from '@/server/schemas/proposal'
import { Audience, Format, Language, Level } from '@/lib/proposal/types'
import { toOrganizerProposal } from '@/lib/proposal/organizer'
import type { Conference } from '@/lib/conference/types'

const topic = { _id: 'topic-1', _type: 'topic', title: 'Kubernetes' }
// The view of the stored row that the admin pages hand the modal.
const workshop = toOrganizerProposal({
  _id: 'talk-1',
  title: 'Kubernetes hands-on',
  description: [
    { _type: 'block', _key: 'b', children: [{ _type: 'span', text: 'Body' }] },
  ],
  language: Language.english,
  format: Format.workshop_120,
  level: Level.beginner,
  audiences: [Audience.developer],
  topics: [topic],
  outline: '',
  prerequisites: 'A laptop with Docker',
  capacity: 25,
  speakers: [{ _id: 'spk-1', name: 'Speaker' }],
  coSpeakerInvitations: [],
})

const conference = {
  _id: 'conf-1',
  formats: [Format.workshop_120],
  topics: [topic],
} as unknown as Conference

beforeEach(() => {
  cleanup()
  updateSpy.mockClear()
})

describe('ProposalManagementModal and a workshop', () => {
  it('an edit sends a payload the server accepts, without a capacity', async () => {
    render(
      <ProposalManagementModal
        isOpen={true}
        onClose={vi.fn()}
        editingProposal={workshop}
        conference={conference}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Update Proposal/ }))

    await waitFor(() => expect(updateSpy).toHaveBeenCalled())
    // As sent over the wire: undefined keys are gone.
    const { data } = JSON.parse(JSON.stringify(updateSpy.mock.calls[0][0]))
    expect(data.format).toBe(Format.workshop_120)
    expect(data).not.toHaveProperty('capacity')
    expect(ProposalAdminUpdateSchema.safeParse(data).error).toBeUndefined()
  })

  // Opened with the page and opened later: the form is seeded in two places.
  it.each([true, false])(
    'an edit shows and keeps the stored prerequisites (open at first: %s)',
    async (openAtFirst) => {
      const modal = (isOpen: boolean) => (
        <ProposalManagementModal
          isOpen={isOpen}
          onClose={vi.fn()}
          editingProposal={workshop}
          conference={conference}
        />
      )
      const { rerender } = render(modal(openAtFirst))
      rerender(modal(true))

      expect(
        screen.getByRole<HTMLTextAreaElement>('textbox', {
          name: /Prerequisites/,
        }).value,
      ).toBe('A laptop with Docker')
      fireEvent.click(screen.getByRole('button', { name: /Update Proposal/ }))
      await waitFor(() => expect(updateSpy).toHaveBeenCalled())
      expect(updateSpy.mock.calls[0][0].data.prerequisites).toBe(
        'A laptop with Docker',
      )
    },
  )
})
