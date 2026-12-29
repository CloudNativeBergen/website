import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { fn } from 'storybook/test'
import { ErasurePreview } from './ErasurePreview'
import { heldSnapshotPreview, sharedSpeakerPreview } from './fixtures'

const meta = {
  title: 'Systems/Admin/Settings/Privacy Erasure Preview',
  component: ErasurePreview,
  args: { preview: sharedSpeakerPreview, onErase: fn() },
} satisfies Meta<typeof ErasurePreview>

export default meta
type Story = StoryObj<typeof meta>

export const SharedSpeaker: Story = {}

export const Refused: Story = {
  args: {
    preview: {
      ...sharedSpeakerPreview,
      refusals: ['Speaker speaker-1: sole organizer of Bergen 2026'],
    },
  },
}

export const HeldSnapshot: Story = {
  args: { preview: heldSnapshotPreview },
}

export const Residual: Story = {
  args: {
    result: {
      clean: false,
      verification: [
        'Speaker speaker-1: RESIDUAL DATA FOUND {"talkSnapshots":1,"talkSnapshotsUnlisted":0}',
        'Sponsor contacts: CLEAN',
      ],
      counts: { speakers: 1 },
    },
  },
}

export const NotVerified: Story = {
  args: {
    result: {
      clean: false,
      verification: [
        'Speaker speaker-1: ERASED, NOT VERIFIED. The verification could not be read, so data may be left. The platform operator re-runs the CLI with this speaker id (runbook, step 5).',
        'Sponsor contacts: CLEAN',
      ],
      counts: { speakers: 1 },
    },
  },
}

export const Verified: Story = {
  args: {
    result: {
      clean: true,
      verification: [
        'Sponsor contacts: CLEAN',
        'Invitations and workshop signups at this organization: CLEAN',
      ],
      counts: { invitations: 1, signups: 1 },
    },
  },
}
