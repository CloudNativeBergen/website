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
      refusals: [
        'Speaker speaker-1: they are the only organizer of Example Conference 2026. Add another organizer to that conference, then run the preview again.',
        'Speaker speaker-1: the erasure is blocked for 1 other reason(s) that can concern records outside this organization. Send this line to the platform operator, who sees each reason with `pnpm erase-speaker speaker-1`.',
      ],
    },
  },
}

/** Only a mailing list can hold the address, for example an old opt-out. */
export const NothingFound: Story = {
  args: {
    preview: {
      email: 'ada@example.com',
      nothingFound: true,
      refusals: [],
      groups: [],
      remains: [
        'Data held by other organizations is neither shown nor touched here.',
      ],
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
        'Speaker speaker-1: RESIDUAL DATA FOUND {"talkSnapshots":1,"talkSnapshotIds":1,"talkSnapshotsUnlisted":0}. 1 document(s) are not named here, because they can be outside this organization. The platform operator finds their ids in the server log.',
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

/** The run stopped at the second profile, after the first was erased. */
export const Stopped: Story = {
  args: {
    result: {
      clean: false,
      verification: [
        'Speaker speaker-1: CLEAN',
        'Speaker speaker-2: OUTCOME UNKNOWN. The erasure was sent but not confirmed, so the profile may or may not be erased. The platform operator re-runs the CLI with this speaker id (runbook, step 5).',
        'Speaker mailing list: NOT UPDATED. The run stopped before the address was removed, so it may still be on it. Ask the platform operator to remove it.',
        'Sponsor mailing list: NOT UPDATED. The run stopped before the address was removed, so it may still be on it. Ask the platform operator to remove it.',
        'Sponsor contacts: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
        'Invitations and workshop signups at this organization: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
      ],
      counts: { speakers: 1, outcomeUnknown: 1 },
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
