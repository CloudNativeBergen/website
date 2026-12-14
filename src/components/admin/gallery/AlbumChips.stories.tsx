import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { AlbumChips } from './AlbumChips'
import { ALBUMS } from './albumFixtures'

// Dark mode: this file has no local decorator, so it uses the global
// `globals.theme` from .storybook/preview.tsx.
const meta = {
  title: 'Systems/Proposals/Admin/Gallery/AlbumChips',
  component: AlbumChips,
  parameters: { layout: 'fullscreen' },
  args: {
    albums: ALBUMS,
    unfiledCount: 81,
    onChange: fn(),
    onManage: fn(),
  },
  decorators: [
    (Story) => (
      <div className="min-h-40 bg-white p-4 dark:bg-gray-900">
        <Story />
      </div>
    ),
  ],
  tags: ['autodocs'],
} satisfies Meta<typeof AlbumChips>

export default meta
type Story = StoryObj<typeof meta>

/** "All" active; chips are keyboard operable. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole('button', { name: /^All, 785 photos$/ }),
    ).toHaveAttribute('aria-pressed', 'true')
    await expect(
      canvas.getByRole('button', { name: 'Unfiled (public), 81 photos' }),
    ).toBeVisible()
    await expect(
      canvas.getByRole('button', {
        name: 'Speaker dinner, visibility Speakers, 64 photos',
      }),
    ).toBeVisible()
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.keyboard('{Enter}')
    await expect(args.onChange).toHaveBeenCalledWith('none')
  },
}

export const AlbumSelected: Story = { args: { value: 'f-heads' } }

/** `?album=` names an album that is not in this edition. */
export const NotFound: Story = {
  args: { value: 'f-foreign' },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('Album not found')
    await userEvent.click(
      canvas.getByRole('button', { name: 'Show all photos' }),
    )
    await expect(args.onChange).toHaveBeenCalledWith(undefined)
  },
}

/** Previous edition: chips filter, no "Manage albums". */
export const ReadOnly: Story = {
  args: { readOnly: true },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).queryByRole('button', { name: 'Manage albums' }),
    ).toBeNull()
  },
}

/** Phone: the chip row scrolls sideways instead of wrapping. */
export const Mobile: Story = {
  parameters: { viewport: { defaultViewport: 'phone' } },
}

export const MobileDark: Story = {
  args: { value: 'f-dinner' },
  parameters: { viewport: { defaultViewport: 'phone' } },
  globals: { theme: 'dark' },
}
