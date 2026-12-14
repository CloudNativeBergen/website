import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test'
import { ImageUploadZone } from './ImageUploadZone'
import { NotificationProvider } from '../NotificationProvider'
import { ALBUMS, PUBLIC_ALBUMS } from './albumFixtures'

// The app's only react-dropzone surface. Kept inspectable in isolation so the
// drop target (which the library renders via getRootProps/getInputProps) can be
// eyeballed after a react-dropzone upgrade — its majors have moved both the
// packaging and the drop semantics.

const meta = {
  title: 'Systems/Proposals/Admin/Gallery/ImageUploadZone',
  component: ImageUploadZone,
  parameters: {
    docs: {
      description: {
        component:
          'Drag-and-drop gallery uploader: metadata row (photographer, location, date/time, featured) above a react-dropzone drop target. Client-side resize + EXIF date extraction happen on drop; uploads run 3-at-a-time with per-file progress. Inspect at 393px and in dark mode.',
      },
    },
  },
  args: {
    onUploadComplete: fn(),
  },
  decorators: [
    (Story) => (
      <NotificationProvider>
        <div className="p-4">
          <Story />
        </div>
      </NotificationProvider>
    ),
  ],
  tags: ['autodocs'],
} satisfies Meta<typeof ImageUploadZone>

export default meta
type Story = StoryObj<typeof meta>

/** Empty state: required metadata fields plus the idle drop target. */
export const Default: Story = {}

/** Pre-filled metadata, as the gallery page passes it from the last upload. */
export const WithDefaultMetadata: Story = {
  args: {
    defaultMetadata: {
      photographer: 'Olav Nordmann',
      location: 'Grieghallen, Bergen',
      date: '2026-06-12T14:30:00Z',
      featured: true,
    },
  },
}

/** Phone width — the metadata row wraps above a full-width drop target. */
export const Mobile: Story = {
  parameters: { viewport: { defaultViewport: 'mobile1' } },
}

const pngFile = async () => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 4
  const blob = await new Promise<Blob>((r) =>
    canvas.toBlob((b) => r(b!), 'image/png'),
  )
  return new File([blob], 'dinner.png', { type: 'image/png' })
}

/**
 * A non-public album exists and no chip is active: the album select has no
 * value and the upload cannot start until the organizer picks one (#2265).
 * Dark mode: this file has no local decorator, so `globals.theme` applies.
 */
export const AlbumRequired: Story = {
  args: { folders: ALBUMS },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const send = spyOn(XMLHttpRequest.prototype, 'open')
    try {
      await userEvent.type(canvas.getByLabelText(/Photographer/), 'Olav')
      await userEvent.type(canvas.getByLabelText(/Location/), 'Grieghallen')
      await expect(canvas.getByLabelText(/Album/)).toHaveValue('')
      await userEvent.upload(
        canvas.getByLabelText('Upload images'),
        await pngFile(),
      )
      const upload = await canvas.findByRole('button', {
        name: 'Upload 1 Image(s)',
      })
      await expect(upload).toBeDisabled()
      await expect(
        canvas.getByText('Choose an album to upload these photos.'),
      ).toBeVisible()
      await userEvent.click(upload)
      await expect(send).not.toHaveBeenCalled()
      await userEvent.selectOptions(canvas.getByLabelText(/Album/), 'f-dinner')
      await waitFor(() => expect(upload).toBeEnabled())
    } finally {
      send.mockRestore()
    }
  },
}

/** Only public albums: "Unfiled (public)" is a safe default. */
export const PublicAlbumsOnly: Story = {
  args: { folders: PUBLIC_ALBUMS },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText(/Album/)).toHaveValue(
      'none',
    )
  },
}

/** Prefilled from the active chip. */
export const PrefilledFromChip: Story = {
  args: { folders: ALBUMS, folder: 'f-heads' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText(/Album/)).toHaveValue(
      'f-heads',
    )
  },
}

/** `?album=` names an unknown album: upload refused, never unfiled. */
export const AlbumNotFound: Story = {
  args: { folders: ALBUMS, folder: 'f-foreign' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('alert')).toHaveTextContent(
      'Album not found',
    )
  },
}

export const AlbumRequiredMobileDark: Story = {
  args: { folders: ALBUMS },
  parameters: { viewport: { defaultViewport: 'phone' } },
  globals: { theme: 'dark' },
}
