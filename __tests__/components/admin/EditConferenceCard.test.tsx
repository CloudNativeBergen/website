/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  act,
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from '@testing-library/react'
import { EditConferenceCard } from '@/components/admin/EditConferenceCard'
import { NotificationProvider } from '@/components/admin/NotificationProvider'

// Capture the payload each fieldset mutation is called with.
const mutateMocks = vi.hoisted(() => ({
  updateBasicInfo: vi.fn(),
  updateVenue: vi.fn(),
  updateDates: vi.fn(),
  updateRegistration: vi.fn(),
  updateCommunication: vi.fn(),
  updateTicketingIds: vi.fn(),
  updateCfpGoals: vi.fn(),
  updateDomains: vi.fn(),
}))

// What the Domains availability probe (#680) reports back as claimed by ANOTHER
// conference. The real query self-excludes this conference server-side.
const probeState = vi.hoisted(() => ({ taken: [] as string[] }))

// What the server answers a save with; null leaves the save unanswered.
const answer = vi.hoisted(() => ({
  data: null as { warning?: string } | null,
  // Fails the save with this message instead.
  error: null as string | null,
  refresh: vi.fn(),
  // Answers the last save late.
  later: null as ((data: unknown) => void) | null,
}))

vi.mock('@/lib/trpc/client', () => {
  const make = (mutate: (input: unknown) => void) => ({
    useMutation: (opts: {
      onSuccess: (data: unknown) => void
      onError: (error: { message: string }) => void
    }) => {
      // As React Query does: a late answer gets the latest render's callback.
      answer.later = opts.onSuccess
      return {
        mutate: (input: unknown) => {
          mutate(input)
          if (answer.error) opts.onError({ message: answer.error })
          else if (answer.data) opts.onSuccess(answer.data)
        },
        isPending: false,
      }
    },
  })
  return {
    api: {
      conference: {
        updateBasicInfo: make(mutateMocks.updateBasicInfo),
        updateVenue: make(mutateMocks.updateVenue),
        updateDates: make(mutateMocks.updateDates),
        updateRegistration: make(mutateMocks.updateRegistration),
        updateCommunication: make(mutateMocks.updateCommunication),
        updateTicketingIds: make(mutateMocks.updateTicketingIds),
        updateCfpGoals: make(mutateMocks.updateCfpGoals),
        updateDomains: make(mutateMocks.updateDomains),
        validateUpdatedDomains: {
          useQuery: () => ({
            data: { taken: probeState.taken },
            isFetching: false,
          }),
        },
      },
      useUtils: () => ({ invalidate: vi.fn() }),
    },
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: answer.refresh }),
}))

function renderCard(props: Parameters<typeof EditConferenceCard>[0]) {
  return render(
    <NotificationProvider>
      <EditConferenceCard {...props} />
    </NotificationProvider>,
  )
}

beforeEach(() => {
  Object.values(mutateMocks).forEach((m) => m.mockReset())
  probeState.taken = []
  answer.data = null
  answer.error = null
  answer.refresh.mockReset()
})
afterEach(() => cleanup())

describe('EditConferenceCard', () => {
  it('opens the modal from the pencil trigger', () => {
    renderCard({
      fieldset: 'basicInfo',
      initialValues: { title: 'DevOpsDays', organizer: 'CNB' },
    })
    // Modal not shown until the trigger is clicked.
    expect(screen.queryByText('Edit Basic Information')).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: 'Edit Basic Information' }),
    )
    expect(screen.getByText('Edit Basic Information')).toBeInTheDocument()
  })

  it('blocks submit and shows an inline error when a required field is cleared', () => {
    renderCard({
      fieldset: 'basicInfo',
      initialValues: { title: 'DevOpsDays', organizer: 'CNB' },
      defaultOpen: true,
    })
    const title = screen.getByLabelText(/Title/) as HTMLInputElement
    fireEvent.change(title, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByText('Title is required')).toBeInTheDocument()
    expect(mutateMocks.updateBasicInfo).not.toHaveBeenCalled()
  })

  it('shows an inline error for an invalid email (communication fieldset)', () => {
    renderCard({
      fieldset: 'communication',
      initialValues: {
        contactEmail: 'hi@example.com',
        cfpEmail: 'cfp@example.com',
        sponsorEmail: 'sponsor@example.com',
      },
      defaultOpen: true,
    })
    const contact = screen.getByLabelText(/Contact Email/) as HTMLInputElement
    fireEvent.change(contact, { target: { value: 'broken' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByText('Enter a valid email address')).toBeInTheDocument()
    expect(mutateMocks.updateCommunication).not.toHaveBeenCalled()
  })

  it('submits a field-scoped payload (keys ⊆ fieldset, trimmed, null-unset)', () => {
    renderCard({
      fieldset: 'basicInfo',
      initialValues: {
        title: 'DevOpsDays',
        organizer: 'CNB',
        city: 'Bergen',
        country: 'Norway',
        tagline: 'Old tagline',
        description: 'Desc',
      },
      defaultOpen: true,
    })
    // Edit the title (with padding to prove trimming) and clear the tagline.
    fireEvent.change(screen.getByLabelText(/Title/), {
      target: { value: '  DevOpsDays 2026  ' },
    })
    fireEvent.change(screen.getByLabelText(/Tagline/), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(mutateMocks.updateBasicInfo).toHaveBeenCalledTimes(1)
    const payload = mutateMocks.updateBasicInfo.mock.calls[0][0] as Record<
      string,
      unknown
    >
    const allowed = [
      'title',
      'organizer',
      'city',
      'country',
      'tagline',
      'description',
    ]
    for (const key of Object.keys(payload)) {
      expect(allowed).toContain(key)
    }
    expect(payload.title).toBe('DevOpsDays 2026')
    // A cleared nullable field is sent as null (unset), not empty string.
    expect(payload.tagline).toBeNull()
  })

  // #2332: the same values again repair a copy in D1 that differs.
  it('lets whoever may edit the event save the ticketing settings unchanged', () => {
    const ticketing = {
      fieldset: 'ticketingIds' as const,
      initialValues: { checkinEventId: 77 },
      defaultOpen: true,
    }
    renderCard({ ...ticketing, readOnlyFields: ['checkinEventId'] })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    cleanup()

    renderCard(ticketing)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(mutateMocks.updateTicketingIds).toHaveBeenCalledWith(
      expect.objectContaining({ checkinEventId: 77, resave: true }),
    )
    cleanup()

    mutateMocks.updateTicketingIds.mockClear()
    renderCard(ticketing)
    fireEvent.change(screen.getByLabelText(/Checkin Customer ID/), {
      target: { value: '6' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(mutateMocks.updateTicketingIds.mock.calls[0][0]).toMatchObject({
      checkinCustomerId: 6,
      checkinEventId: 77,
    })
    expect(mutateMocks.updateTicketingIds.mock.calls[0][0]).not.toHaveProperty(
      'resave',
    )
    cleanup()

    renderCard({
      fieldset: 'basicInfo',
      initialValues: { title: 'DevOpsDays', organizer: 'CNB' },
      defaultOpen: true,
    })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  // #2332: reopened, the form shows the old value, and saving that unchanged
  // would put it back in D1.
  it('stays open with the new value when only D1 took the change', async () => {
    const changeEvent = () => {
      renderCard({
        fieldset: 'ticketingIds',
        initialValues: { checkinEventId: 77 },
        defaultOpen: true,
      })
      fireEvent.change(screen.getByLabelText(/Checkin Event ID/), {
        target: { value: '88' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    }
    answer.data = { warning: 'Only partly saved: save again.' }
    changeEvent()
    expect(screen.getByRole('alert')).toHaveTextContent('Only partly saved')
    expect(screen.queryByText('Settings updated')).not.toBeInTheDocument()
    expect(answer.refresh).not.toHaveBeenCalled()
    // A closed dialog leaves the page a moment later.
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const retry = mutateMocks.updateTicketingIds.mock.calls[1][0]
    expect(retry).toMatchObject({ checkinEventId: 88 })
    expect(retry).not.toHaveProperty('resave')
    cleanup()

    answer.data = {}
    changeEvent()
    expect(screen.getByText('Settings updated')).toBeInTheDocument()
    expect(answer.refresh).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull(),
    )
  })

  describe('after a partly saved ticketing change', () => {
    const open = (readOnlyFields?: string[]) =>
      renderCard({
        fieldset: 'ticketingIds',
        initialValues: { checkinCustomerId: 6, checkinEventId: 77 },
        defaultOpen: true,
        readOnlyFields,
      })
    const type = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } })
    const click = (name: string) =>
      fireEvent.click(screen.getByRole('button', { name }))
    const sent = () => mutateMocks.updateTicketingIds.mock.lastCall![0]
    beforeEach(() => {
      answer.data = { warning: 'Only partly saved: save again.' }
    })

    // `resave` copies the event IDs alone, so D1 would keep the new customer.
    it('sends a typed-back value as an ordinary save', () => {
      open()
      type(/Checkin Customer ID/, '5')
      click('Save')
      type(/Checkin Customer ID/, '6')
      click('Save')
      expect(sent()).toMatchObject({ checkinCustomerId: 6 })
      expect(sent()).not.toHaveProperty('resave')
    })

    it('names what was changed, through a second partial save', () => {
      open()
      type(/Checkin Event ID/, '88')
      click('Save')
      type(/Checkin Event ID/, '77')
      click('Save')
      click('Save')
      expect(sent()).toMatchObject({ partlySaved: ['checkinEventId'] })
    })

    it('names what was sent, not what was typed while saving', () => {
      answer.data = null
      open()
      type(/Checkin Event ID/, '88')
      click('Save')
      type(/Checkin Event ID/, '77')
      act(() => answer.later!({ warning: 'Only partly saved: save again.' }))
      click('Save')
      expect(sent()).toMatchObject({ partlySaved: ['checkinEventId'] })
    })

    // The write can have timed out after D1 stored it.
    it('names what was sent when the save failed', () => {
      answer.error = 'Timed out'
      open()
      type(/Checkin Event ID/, '88')
      click('Save')
      type(/Checkin Event ID/, '77')
      click('Save')
      expect(sent()).toMatchObject({ partlySaved: ['checkinEventId'] })
      expect(sent()).not.toHaveProperty('resave')
    })

    it('keeps a refused unchanged save a resave', () => {
      answer.error = 'The ticketing settings have changed'
      open()
      click('Save')
      click('Save')
      expect(sent()).toMatchObject({ resave: true })
      expect(sent()).not.toHaveProperty('partlySaved')
    })

    it('lets an organizer save the old value back', () => {
      open(['checkinEventId'])
      type(/Checkin Customer ID/, '5')
      click('Save')
      type(/Checkin Customer ID/, '6')
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    })

    it('refreshes the page on Cancel, and forgets it on reopening', () => {
      open()
      type(/Checkin Customer ID/, '5')
      click('Save')
      click('Cancel')
      expect(answer.refresh).toHaveBeenCalledTimes(1)

      click('Edit External Integrations')
      click('Save')
      expect(sent()).toMatchObject({ resave: true })
      expect(sent()).not.toHaveProperty('partlySaved')
    })

    it('does not refresh on Cancel when nothing was partly saved', () => {
      open()
      click('Cancel')
      expect(answer.refresh).not.toHaveBeenCalled()
    })

    it('refreshes the page when the form was closed during the save', () => {
      answer.data = null
      open()
      type(/Checkin Customer ID/, '5')
      click('Save')
      click('Cancel')
      expect(answer.refresh).not.toHaveBeenCalled()
      act(() => answer.later!({ warning: 'Only partly saved: save again.' }))
      expect(answer.refresh).toHaveBeenCalledTimes(1)
    })
  })

  it('wires the dirty-close guard: editing then closing prompts a discard confirm', () => {
    renderCard({
      fieldset: 'venue',
      initialValues: { venueName: 'Grieghallen', venueAddress: 'Bergen' },
      defaultOpen: true,
    })
    // Pristine: the Save button is disabled until something changes.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/Venue Name/), {
      target: { value: 'New Hall' },
    })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()

    // Closing a dirty modal reveals the in-dialog discard confirm.
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument()
  })
})

/**
 * The editor-side mirror of `updateDomains`' global-uniqueness guard (#680).
 * The server is the authority; this only has to surface the conflict inline and
 * refuse to submit a payload the mutation would reject anyway.
 */
describe('EditConferenceCard — Domains availability probe (#680)', () => {
  const CURRENT = 'cloudnativebergen.no'

  function openDomainsEditor() {
    renderCard({
      fieldset: 'domains',
      initialValues: { domains: [CURRENT] },
      currentDomain: CURRENT,
      defaultOpen: true,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add domain' }))
    fireEvent.change(screen.getByLabelText('domain 2'), {
      target: { value: '2026.cnb.no' },
    })
    // Satisfy the dangerous-fieldset type-to-confirm gate so the probe is the
    // only thing that can still block Save.
    fireEvent.change(screen.getByLabelText(`Type ${CURRENT} to confirm`), {
      target: { value: CURRENT },
    })
  }

  it('flags a row the probe reports as claimed elsewhere and blocks Save', () => {
    probeState.taken = ['2026.cnb.no']
    openDomainsEditor()
    expect(
      screen.getByText('Already used by another conference'),
    ).toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save domains' })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(mutateMocks.updateDomains).not.toHaveBeenCalled()
  })

  it('leaves an available domain submittable', () => {
    probeState.taken = []
    openDomainsEditor()
    expect(
      screen.queryByText('Already used by another conference'),
    ).not.toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save domains' })
    expect(save).toBeEnabled()
    fireEvent.click(save)
    expect(mutateMocks.updateDomains).toHaveBeenCalledWith({
      domains: [CURRENT, '2026.cnb.no'],
    })
  })
})
