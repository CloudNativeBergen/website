import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, within } from 'storybook/test'

import { MessageNotificationTemplate } from './MessageNotificationTemplate'

/**
 * The email about a new message in a thread. Emails have no dark mode, so these
 * render on a light surface: that is what lands in the inbox.
 */
const meta = {
  title: 'Systems/Email/Message Notification',
  component: MessageNotificationTemplate,
  args: {
    recipientName: 'Ada Lovelace',
    authorName: 'Grace Hopper',
    subject: 'Kubernetes at the edge',
    excerpt: 'Could you shorten the abstract?',
    replyUrl: 'https://cloudnativebergen.dev/cfp/messages/conv-1',
    preferencesUrl:
      'https://cloudnativebergen.dev/cfp/profile#notification-settings',
    eventName: 'Cloud Native Days Bergen',
    eventLocation: 'Bergen, Norway',
    eventDate: 'October 28, 2026',
    eventUrl: 'https://cloudnativebergen.dev',
  },
  decorators: [
    (Story: () => React.ReactElement) => (
      <div className="min-h-screen bg-white p-4">
        <Story />
      </div>
    ),
  ],
  parameters: { layout: 'fullscreen', options: { showPanel: false } },
} satisfies Meta<typeof MessageNotificationTemplate>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole('link', { name: 'Reply in app' }),
    ).toBeVisible()
  },
}

/** No domain, so no host can open the thread: the email has no links. */
export const ConferenceWithoutDomain: Story = {
  args: { replyUrl: undefined, preferencesUrl: undefined, eventUrl: '' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByRole('link')).toBeNull()
  },
}
