import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, fn, screen, userEvent, waitFor } from 'storybook/test'
import { ManageAlbumsDialog } from './ManageAlbumsDialog'
import { ALBUMS } from './albumFixtures'

// Dark mode: no local decorator, so the global `globals.theme` applies.
const meta = {
  title: 'Systems/Proposals/Admin/Gallery/ManageAlbumsDialog',
  component: ManageAlbumsDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    isOpen: true,
    albums: ALBUMS,
    onClose: fn(),
    onCreate: fn(),
    onUpdate: fn(),
    onDelete: fn(),
  },
  tags: ['autodocs'],
} satisfies Meta<typeof ManageAlbumsDialog>

export default meta
type Story = StoryObj<typeof meta>

/**
 * Visibility has no default; delete is refused while an album holds photos;
 * making an album more open asks first, more private applies at once.
 */
export const Default: Story = {
  play: async ({ args }) => {
    const add = await screen.findByRole('button', { name: 'Add album' })
    await userEvent.type(screen.getByLabelText('New album'), 'Backstage')
    await expect(add).toBeDisabled()
    await userEvent.selectOptions(
      screen.getByLabelText('Visibility'),
      'speakers',
    )
    await userEvent.click(add)
    await expect(args.onCreate).toHaveBeenCalledWith({
      name: 'Backstage',
      visibility: 'speakers',
    })

    const del = screen.getByRole('button', {
      name: /^Delete Day 1: move or delete/,
    })
    await userEvent.click(del)
    await expect(args.onDelete).not.toHaveBeenCalled()
    await userEvent.click(
      screen.getByRole('button', { name: 'Delete Workshops' }),
    )
    await expect(args.onDelete).toHaveBeenCalledWith('f-empty')

    // More private: applied at once.
    await userEvent.selectOptions(
      screen.getByLabelText('Visibility of Day 2'),
      'speakers',
    )
    await expect(args.onUpdate).toHaveBeenCalledWith({
      id: 'f-day2',
      visibility: 'speakers',
    })
    // More open: confirmation names the audience and the count.
    await userEvent.selectOptions(
      screen.getByLabelText('Visibility of Speaker dinner'),
      'public',
    )
    await waitFor(() =>
      expect(
        screen.getByText(
          '64 photos become visible to everyone on the public site.',
        ),
      ).toBeVisible(),
    )
    await expect(args.onUpdate).toHaveBeenCalledTimes(1)
    await userEvent.click(
      screen.getByRole('button', { name: 'Change visibility' }),
    )
    await expect(args.onUpdate).toHaveBeenLastCalledWith({
      id: 'f-dinner',
      visibility: 'public',
    })
  },
}

/** Previous edition: nothing renders. */
export const ReadOnly: Story = {
  args: { readOnly: true },
  play: async () => {
    await expect(screen.queryByText('Manage albums')).toBeNull()
  },
}

export const Mobile: Story = {
  parameters: { viewport: { defaultViewport: 'phone' } },
}

export const MobileDark: Story = {
  parameters: { viewport: { defaultViewport: 'phone' } },
  globals: { theme: 'dark' },
}
