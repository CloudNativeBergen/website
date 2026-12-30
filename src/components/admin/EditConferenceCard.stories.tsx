import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { userEvent, screen, expect } from 'storybook/test'
import { http, HttpResponse } from 'msw'
import { ThemeProvider } from 'next-themes'
import { EditConferenceCard } from './EditConferenceCard'
import { NotificationProvider } from './NotificationProvider'

// Every fieldset mutation resolves successfully so a Save in a story never
// hits the network unhandled.
const ok = () =>
  HttpResponse.json({ result: { data: { success: true, updated: {} } } })
const handlers = [
  http.post('/api/trpc/conference.updateBasicInfo', ok),
  http.post('/api/trpc/conference.updateVenue', ok),
  http.post('/api/trpc/conference.updateDates', ok),
  http.post('/api/trpc/conference.updateRegistration', ok),
  http.post('/api/trpc/conference.updateCommunication', ok),
  http.post('/api/trpc/conference.updateTicketingIds', ok),
  http.post('/api/trpc/conference.updateCfpGoals', ok),
  http.post('/api/trpc/conference.updateSocialLinks', ok),
  http.post('/api/trpc/conference.updateVanityMetrics', ok),
  http.post('/api/trpc/conference.updateSponsorBenefits', ok),
  http.post('/api/trpc/conference.updateSponsorshipCustomization', ok),
  http.post('/api/trpc/conference.updateDomains', ok),
  http.post('/api/trpc/conference.updateAnnouncement', ok),
  http.post('/api/trpc/conference.updateLifecycleStatus', ok),
]

/**
 * The Domains availability probe (#680) with a canned `taken` list. Default: no
 * hostname is claimed elsewhere, so the Domains stories behave as before.
 */
const handlersWithProbe = (taken: string[] = []) => [
  ...handlers,
  http.get('/api/trpc/conference.validateUpdatedDomains', () =>
    HttpResponse.json({ result: { data: { taken } } }),
  ),
]

const announcementInitial = {
  announcement: [
    {
      _type: 'block',
      _key: 'b1',
      style: 'h2',
      children: [{ _type: 'span', _key: 's1', text: 'Tickets are live!' }],
    },
    {
      _type: 'block',
      _key: 'b2',
      style: 'normal',
      children: [
        { _type: 'span', _key: 's2', text: 'Early-bird pricing ends soon.' },
      ],
    },
  ],
}

const meta = {
  title: 'Systems/Settings/Admin/EditConferenceCard',
  component: EditConferenceCard,
  parameters: {
    layout: 'fullscreen',
    msw: { handlers: handlersWithProbe() },
    docs: {
      description: {
        component:
          'SE-1a — the shared, fieldset-parameterized editor behind each admin settings InfoCard. A 44px pencil opens a mobile-sheet ModalShell form scoped to ONE scalar fieldset; Save patches only that fieldset and refreshes the server-rendered card. Stories open the modal on mount (`defaultOpen`) so the form is the subject.',
      },
    },
  },
  decorators: [
    (Story, ctx) => {
      const dark = ctx.parameters.theme === 'dark'
      return (
        // ModalShell reads next-themes and HeadlessUI portals the dialog to
        // <body> (outside any wrapper div), so forcing the theme here is what
        // actually renders the modal dark — a plain `.dark` wrapper wouldn't
        // reach the portal.
        <ThemeProvider
          attribute="class"
          forcedTheme={dark ? 'dark' : 'light'}
          enableSystem={false}
        >
          <NotificationProvider>
            <div className={dark ? 'dark' : ''}>
              <div className="min-h-screen bg-white p-6 dark:bg-gray-950">
                <Story />
              </div>
            </div>
          </NotificationProvider>
        </ThemeProvider>
      )
    },
  ],
  tags: ['autodocs'],
} satisfies Meta<typeof EditConferenceCard>

export default meta
type Story = StoryObj<typeof meta>

const datesInitial = {
  startDate: '2026-10-15',
  endDate: '2026-10-16',
  cfpStartDate: '2026-01-10',
  cfpEndDate: '2026-05-01',
  cfpNotifyDate: '2026-06-15',
  programDate: '2026-07-01',
  travelSupportPaymentDate: '2026-11-01',
  travelSupportBudget: 50000,
  earlyBirdEndDate: '2026-07-01',
  registrationCloseDate: '2026-10-08',
  speakersAnnouncedDate: '2026-06-22',
  sponsorDeadlineDate: '2026-09-03',
  recordingsLiveDate: '2026-10-30',
}

const communicationInitial = {
  contactEmail: 'hello@cloudnativebergen.dev',
  cfpEmail: 'cfp@cloudnativebergen.dev',
  sponsorEmail: 'sponsors@cloudnativebergen.dev',
  salesNotificationChannel: '#cnb-sales',
  cfpNotificationChannel: '#cnb-cfp',
}

/** A text + date + number fieldset (the Dates & Timeline card), modal open. */
export const TextDateFieldset: Story = {
  args: { fieldset: 'dates', initialValues: datesInitial, defaultOpen: true },
}

export const TextDateFieldsetDark: Story = {
  args: { fieldset: 'dates', initialValues: datesInitial, defaultOpen: true },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** An email fieldset (Communication) showing the inline validation error state. */
export const EmailFieldsetError: Story = {
  args: {
    fieldset: 'communication',
    initialValues: communicationInitial,
    defaultOpen: true,
  },
  play: async () => {
    // ModalShell portals to <body>, so query the whole document, not the canvas.
    const contact = await screen.findByLabelText(/Contact Email/)
    await userEvent.clear(contact)
    await userEvent.type(contact, 'not-an-email')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Enter a valid email address')
  },
}

export const EmailFieldsetErrorDark: Story = {
  args: {
    fieldset: 'communication',
    initialValues: communicationInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
  play: async () => {
    // ModalShell portals to <body>, so query the whole document, not the canvas.
    const contact = await screen.findByLabelText(/Contact Email/)
    await userEvent.clear(contact)
    await userEvent.type(contact, 'not-an-email')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Enter a valid email address')
  },
}

// === SE-1b: array & object fieldsets ======================================

const socialLinksInitial = {
  socialLinks: [
    'https://bsky.app/profile/cloudnativebergen.no',
    'https://www.linkedin.com/company/cloud-native-bergen',
  ],
}

/** The string-list editor (Social Links) — add/remove/reorder + URL rows. */
export const StringListEditor: Story = {
  args: {
    fieldset: 'socialLinks',
    initialValues: socialLinksInitial,
    defaultOpen: true,
  },
}

export const StringListEditorDark: Story = {
  args: {
    fieldset: 'socialLinks',
    initialValues: socialLinksInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** Adds a row, then removes it — asserting the row count via inputs. */
export const StringListAddRemove: Story = {
  args: {
    fieldset: 'socialLinks',
    initialValues: socialLinksInitial,
    defaultOpen: true,
  },
  play: async () => {
    const rowsBefore = screen.getAllByLabelText(/^link \d+$/)
    expect(rowsBefore).toHaveLength(2)

    await userEvent.click(screen.getByRole('button', { name: 'Add link' }))
    expect(screen.getAllByLabelText(/^link \d+$/)).toHaveLength(3)

    await userEvent.click(screen.getByRole('button', { name: 'Remove link 3' }))
    expect(screen.getAllByLabelText(/^link \d+$/)).toHaveLength(2)
  },
}

/** Moving row 1 down swaps it with row 2. */
export const StringListReorder: Story = {
  args: {
    fieldset: 'socialLinks',
    initialValues: socialLinksInitial,
    defaultOpen: true,
  },
  play: async () => {
    const first = screen.getByLabelText('link 1') as HTMLInputElement
    const second = screen.getByLabelText('link 2') as HTMLInputElement
    const firstValue = first.value
    const secondValue = second.value

    await userEvent.click(
      screen.getByRole('button', { name: 'Move link 1 down' }),
    )

    expect((screen.getByLabelText('link 1') as HTMLInputElement).value).toBe(
      secondValue,
    )
    expect((screen.getByLabelText('link 2') as HTMLInputElement).value).toBe(
      firstValue,
    )
  },
}

const vanityMetricsInitial = {
  vanityMetrics: [
    { _key: 'k1', label: 'Attendees', value: '400+' },
    { _key: 'k2', label: 'Talks', value: '32' },
  ],
}

/** The object-list editor (Vanity Metrics) — two-column rows. */
export const ObjectListEditor: Story = {
  args: {
    fieldset: 'vanityMetrics',
    initialValues: vanityMetricsInitial,
    defaultOpen: true,
  },
}

export const ObjectListEditorDark: Story = {
  args: {
    fieldset: 'vanityMetrics',
    initialValues: vanityMetricsInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** Sponsor Benefits — object-list with a Heroicon select column. */
export const ObjectListWithSelect: Story = {
  args: {
    fieldset: 'sponsorBenefits',
    initialValues: {
      sponsorBenefits: [
        {
          _key: 'b1',
          title: 'Reach senior engineers',
          description: 'Speak to the people who build the platforms.',
          icon: 'RocketLaunchIcon',
        },
      ],
    },
    defaultOpen: true,
  },
}

const domainsInitial = {
  domains: ['cloudnativebergen.no', 'cloudnativeday.no'],
}

/**
 * The safeguarded Domains modal: red warning banner, a LOCKED current-domain row
 * (lock icon, non-removable), a type-to-confirm input and a disabled red Save.
 */
export const DomainsDangerous: Story = {
  args: {
    fieldset: 'domains',
    initialValues: domainsInitial,
    currentDomain: 'cloudnativebergen.no',
    defaultOpen: true,
  },
}

export const DomainsDangerousDark: Story = {
  args: {
    fieldset: 'domains',
    initialValues: domainsInitial,
    currentDomain: 'cloudnativebergen.no',
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/**
 * #680 — the organizer types a hostname ANOTHER conference already routes. The
 * availability probe reports it, the row carries the inline conflict message and
 * the red Save stays disabled even with the confirm token typed, because
 * `updateDomains` would refuse the payload anyway.
 */
export const DomainsTakenElsewhere: Story = {
  args: {
    fieldset: 'domains',
    initialValues: { domains: ['cloudnativebergen.no'] },
    currentDomain: 'cloudnativebergen.no',
    defaultOpen: true,
  },
  parameters: {
    msw: { handlers: handlersWithProbe(['2026.cloudnativeday.no']) },
  },
  play: async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Add domain' }))
    await userEvent.type(
      screen.getByLabelText('domain 2'),
      '2026.cloudnativeday.no',
    )
    await userEvent.type(
      screen.getByLabelText(/Type cloudnativebergen\.no to confirm/),
      'cloudnativebergen.no',
    )
    expect(
      await screen.findByText('Already used by another conference'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save domains' })).toBeDisabled()
  },
}

export const DomainsTakenElsewhereDark: Story = {
  ...DomainsTakenElsewhere,
  parameters: {
    msw: { handlers: handlersWithProbe(['2026.cloudnativeday.no']) },
    theme: 'dark',
    backgrounds: { default: 'dark' },
  },
}

/** The rich-text Announcement fieldset — the portable-text editor + toolbar. */
export const RichTextAnnouncement: Story = {
  args: {
    fieldset: 'announcement',
    initialValues: announcementInitial,
    defaultOpen: true,
  },
}

export const RichTextAnnouncementDark: Story = {
  args: {
    fieldset: 'announcement',
    initialValues: announcementInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** Save stays disabled until the current domain is typed verbatim. */
export const DomainsConfirmGating: Story = {
  args: {
    fieldset: 'domains',
    initialValues: domainsInitial,
    currentDomain: 'cloudnativebergen.no',
    defaultOpen: true,
  },
  play: async () => {
    // The current-domain row is locked (no remove button, a lock affordance).
    expect(screen.queryByRole('button', { name: 'Remove domain 1' })).toBeNull()

    // Make a change (add a domain) so only the confirm gate blocks Save.
    await userEvent.click(screen.getByRole('button', { name: 'Add domain' }))
    const newRow = screen.getByLabelText('domain 3')
    await userEvent.type(newRow, 'cnd.example.com')

    const save = screen.getByRole('button', { name: 'Save domains' })
    expect(save).toBeDisabled()

    const confirm = screen.getByLabelText(
      /Type cloudnativebergen\.no to confirm/,
    )
    await userEvent.type(confirm, 'cloudnativebergen.no')
    expect(save).toBeEnabled()
  },
}

const lifecycleInitial = {
  lifecycleStatus: 'cancelled',
  lifecycleHeadline: '',
  lifecycleMessage:
    'After a great deal of deliberation we have decided not to run the 2026 edition. Everyone who bought a ticket has been refunded in full.',
  lifecycleLinkLabel: 'Read the full statement',
  lifecycleLinkHref: '/info',
}

/**
 * The Event Status fieldset — the ONLY lifecycle switch in the product. A select
 * with a "— None —" option (the normal state) plus the notice copy, so an
 * organizer can call an edition off without opening Sanity Studio.
 */
export const LifecycleStatusFieldset: Story = {
  args: {
    fieldset: 'lifecycle',
    initialValues: lifecycleInitial,
    defaultOpen: true,
  },
}

export const LifecycleStatusFieldsetDark: Story = {
  args: {
    fieldset: 'lifecycle',
    initialValues: lifecycleInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

const registrationInitial = {
  registrationEnabled: true,
  registrationLink: 'https://event.checkin.no/999999',
  sponsorRegistrationLink:
    'https://event.checkin.no/999999?action=invite&category=111111&pass=EXAMPLE-SPONSOR-TOKEN',
  speakerRegistrationLink:
    'https://event.checkin.no/999999?action=invite&category=222222&pass=EXAMPLE-SPEAKER-TOKEN',
}

/**
 * The Registration fieldset — where the two privileged Checkin invite links are
 * pasted. Both are shared URLs that reveal an invitation-gated ticket category,
 * so the help text under each one says what it grants and where it may appear.
 * Neither is ever read on a public surface.
 */
export const RegistrationFieldset: Story = {
  args: {
    fieldset: 'registration',
    initialValues: registrationInitial,
    defaultOpen: true,
  },
}

export const RegistrationFieldsetDark: Story = {
  args: {
    fieldset: 'registration',
    initialValues: registrationInitial,
    defaultOpen: true,
  },
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

const ticketingInitial = {
  ticketingProvider: 'checkin',
  checkinCustomerId: 1234,
  checkinEventId: 999999,
}

/**
 * The Ticketing fieldset as a platform operator sees it. Save is enabled
 * without a change: saving the values shown repairs a new database that differs.
 */
export const TicketingFieldset: Story = {
  args: {
    fieldset: 'ticketingIds',
    initialValues: ticketingInitial,
    defaultOpen: true,
  },
  play: async () => {
    await expect(
      await screen.findByRole('button', { name: 'Save' }),
    ).toBeEnabled()
  },
}

export const TicketingFieldsetDark: Story = {
  ...TicketingFieldset,
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** Only the new database took the change: the form stays open to save again. */
export const TicketingFieldsetPartlySaved: Story = {
  ...TicketingFieldset,
  parameters: {
    msw: {
      handlers: [
        http.post('/api/trpc/conference.updateTicketingIds', () =>
          HttpResponse.json({
            result: {
              data: {
                success: true,
                updated: null,
                warning:
                  'Only partly saved: the new database has your change, the old one does not, so the old value may still be shown. Save again to finish.',
              },
            },
          }),
        ),
      ],
    },
  },
  play: async () => {
    const event = await screen.findByLabelText(/Checkin Event ID/)
    await userEvent.clear(event)
    await userEvent.type(event, '888888')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only partly saved',
    )
    await expect(event).toHaveValue(888888)
  },
}

/** The same fieldset for an organizer, who cannot change the event IDs. */
export const TicketingFieldsetReadOnly: Story = {
  args: {
    ...TicketingFieldset.args,
    readOnlyFields: ['checkinEventId', 'titoAccountSlug', 'titoEventSlug'],
  },
  play: async () => {
    await expect(
      await screen.findByRole('button', { name: 'Save' }),
    ).toBeDisabled()
  },
}

/** An organizer whose change was partly saved can save the old value back. */
export const TicketingFieldsetReadOnlyPartlySaved: Story = {
  args: TicketingFieldsetReadOnly.args,
  parameters: TicketingFieldsetPartlySaved.parameters,
  play: async () => {
    const customer = await screen.findByLabelText(/Checkin Customer ID/)
    const before = (customer as HTMLInputElement).value
    await userEvent.clear(customer)
    await userEvent.type(customer, '999')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    await userEvent.clear(customer)
    await userEvent.type(customer, before)
    await expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  },
}
