import type { OrgErasurePreview } from '@/lib/privacy/org-erasure'

/** A speaker shared with another organization, plus this org's own records. */
export const sharedSpeakerPreview: OrgErasurePreview = {
  email: 'ada@example.com',
  nothingFound: false,
  refusals: [],
  groups: [
    {
      kind: 'speaker',
      title: 'Speaker profile',
      action: 'keep',
      note: 'Shared with another organization, so it is NOT erased here.',
      items: [
        {
          id: 'speaker-1',
          label:
            'Ada Lovelace — kept: This speaker is also connected to another organization.',
        },
      ],
    },
    {
      kind: 'invitations',
      title: 'Co-speaker invitations',
      action: 'erase',
      note: 'Deleted.',
      items: [{ id: 'inv-1', label: 'Analytical engines (declined)' }],
    },
    {
      kind: 'workshops',
      title: 'Workshop signups',
      action: 'erase',
      note: 'Deleted.',
      items: [{ id: 'ws-1', label: 'Kubernetes 101 (Bergen 2026)' }],
    },
    {
      kind: 'login',
      title: 'Workshop login (WorkOS)',
      action: 'keep',
      note: 'Kept: they also have workshop signups at another organization’s conference.',
      items: [{ id: 'user_01', label: 'user_01' }],
    },
  ],
  remains: [
    'The speaker profile, and the talks that point at it, stay: the person also has data at another organization.',
  ],
}

/** A full erasure that has to leave a profile copy in a scheduled release. */
export const heldSnapshotPreview: OrgErasurePreview = {
  email: 'ada@example.com',
  nothingFound: false,
  refusals: [],
  groups: [
    {
      kind: 'speaker',
      title: 'Speaker profile',
      action: 'erase',
      note: 'Anonymised in place: name becomes "Deleted speaker", email, photo, bio, links and logins are removed.',
      items: [{ id: 'speaker-1', label: 'Ada Lovelace' }],
    },
    {
      kind: 'heldSnapshots',
      title: 'Profile copies on talks that cannot be cleared now',
      action: 'keep',
      note: 'A talk keeps a copy of the speaker’s profile from when it was submitted. These copies stay, and the verification will not say CLEAN. Do what each line says, keep an unscheduled release unscheduled until the erasure is done, and run the preview again before you erase: afterwards only the platform operator can finish, with the CLI.',
      items: [
        {
          id: 'versions.rAutumn.talk-1',
          label:
            'Analytical engines: the copy waits in a release that is not active (Sanity locks it): unschedule the release, run the erasure, and only then schedule or archive it again. Do not archive it first: that only hides the copy, and unarchiving brings it back',
        },
      ],
    },
  ],
  remains: [
    'Data held by other organizations is neither shown nor touched here.',
  ],
}
