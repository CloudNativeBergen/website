import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { http, HttpResponse } from 'msw'
import { BadgeManagementClient } from './BadgeManagementClient'
import { NotificationProvider } from './NotificationProvider'
import type { Speaker } from '@/lib/speaker/types'
import type { ProposalExisting } from '@/lib/proposal/types'
import type { BadgeRecord } from '@/lib/badge/types'

const mockSpeakers: Array<Speaker & { proposals?: ProposalExisting[] }> = [
  {
    _id: 'speaker-1',
    _rev: '1',
    _createdAt: '2026-01-10T00:00:00Z',
    _updatedAt: '2026-01-10T00:00:00Z',
    name: 'Ada Lovelace',
    email: 'ada@example.org',
    slug: 'ada-lovelace',
    title: 'Principal Engineer, Analytical Engines',
    isOrganizer: false,
    proposals: [],
  },
  {
    _id: 'speaker-2',
    _rev: '1',
    _createdAt: '2026-01-11T00:00:00Z',
    _updatedAt: '2026-01-11T00:00:00Z',
    name: 'Grace Hopper',
    email: 'grace@example.org',
    slug: 'grace-hopper',
    title: 'Compiler Architect',
    isOrganizer: true,
    proposals: [],
  },
]

const mockBadges: BadgeRecord[] = [
  {
    _id: 'badge-1',
    _createdAt: '2026-10-01T10:00:00Z',
    _updatedAt: '2026-10-01T10:00:00Z',
    badgeId: 'badge-ada-2026',
    speaker: mockSpeakers[0],
    conference: {
      _ref: 'conf-2026',
      _type: 'reference',
    },
    badgeType: 'speaker',
    issuedAt: '2026-10-01T10:00:00Z',
    badgeJson: '{}',
    verificationUrl: 'https://cloudnativedays.no/badge/badge-ada-2026',
    emailSent: true,
  },
]

const meta: Meta<typeof BadgeManagementClient> = {
  title: 'Systems/Speakers/BadgeManagementClient',
  component: BadgeManagementClient,
  parameters: {
    layout: 'fullscreen',
    msw: {
      handlers: [
        http.get('/api/trpc/badge.admin.list', () =>
          HttpResponse.json({ result: { data: mockBadges } }),
        ),
        http.post('/api/trpc/badge.admin.issue', () =>
          HttpResponse.json({
            result: { data: { success: true, message: 'Badge issued' } },
          }),
        ),
        http.post('/api/trpc/badge.admin.bulkIssue', () =>
          HttpResponse.json({
            result: {
              data: { summary: { successful: 1, failed: 0 }, results: [] },
            },
          }),
        ),
        http.post('/api/trpc/badge.admin.rebake', () =>
          HttpResponse.json({ result: { data: { success: true } } }),
        ),
        http.post('/api/trpc/badge.admin.delete', () =>
          HttpResponse.json({
            result: { data: { success: true, message: 'Badge deleted' } },
          }),
        ),
      ],
    },
  },
  decorators: [
    (Story) => (
      <NotificationProvider>
        <div className="min-h-screen bg-gray-50 p-6 dark:bg-gray-900">
          <Story />
        </div>
      </NotificationProvider>
    ),
  ],
}

export default meta
type Story = StoryObj<typeof BadgeManagementClient>

export const Default: Story = {
  args: {
    conferenceTitle: 'Cloud Native Days Norway 2026',
    conferenceStartDate: '2026-10-15',
    domain: 'cloudnativedays.no',
    initialSpeakers: mockSpeakers,
    initialBadges: mockBadges,
  },
}

export const Mobile: Story = {
  ...Default,
  parameters: {
    layout: 'fullscreen',
    viewport: {
      defaultViewport: 'mobile1',
    },
  },
}
