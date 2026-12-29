import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { NotificationProvider } from './NotificationProvider'
import { OrganizerActions, OrganizerList } from './OrganizersSection'

const meta = {
  title: 'Systems/Settings/Admin/OrganizerList',
  component: OrganizerList,
  parameters: { layout: 'padded' },
  decorators: [
    (Story) => (
      <div className="max-w-xl rounded-lg bg-white p-6 dark:bg-gray-900">
        <Story />
      </div>
    ),
  ],
  args: {
    source: 'identity',
    orgId: 'org-1',
    organizers: [{ name: 'Hanna Sørensen' }],
    members: [
      { userId: 'u1', name: 'Hanna Sørensen', role: 'owner' },
      { userId: 'u2', name: 'Mikael Berg', role: 'admin' },
      { userId: 'u3', name: 'Priya Sharma', role: 'member' },
    ],
  },
} satisfies Meta<typeof OrganizerList>

export default meta
type Story = StoryObj<typeof meta>

/** Identity owns the roles: read-only, changed in Kontroll. */
export const Identity: Story = {}

export const IdentityDark: Story = {
  globals: { theme: 'dark' },
}

/** The members could not be read: said so, never an empty list. */
export const Unreadable: Story = { args: { source: 'unknown', members: null } }

/** Sanity owns the roles: the list as before. */
export const Sanity: Story = { args: { source: 'sanity', members: null } }

/** The editors, offered only while Sanity owns the roles. */
export const SanityActions: Story = {
  render: () => (
    <NotificationProvider>
      <OrganizerActions
        source="sanity"
        organizers={[
          { _id: 'sp-1', name: 'Hanna Sørensen' },
          { _id: 'sp-2', name: 'Mikael Berg' },
        ]}
        currentUserId="sp-1"
      />
    </NotificationProvider>
  ),
}
