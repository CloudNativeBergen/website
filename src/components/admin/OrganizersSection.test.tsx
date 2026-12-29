/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('@/components/admin/OrganizersEditor', () => ({
  OrganizersEditor: () => <button>Edit organizers</button>,
}))
vi.mock('@/components/organizer-invite', () => ({
  OrganizerInvitesEditor: () => <button>Invite organizer</button>,
}))
import { OrganizerActions, OrganizerList } from './OrganizersSection'

afterEach(cleanup)

const organizers = [{ name: 'Sanity Sara' }]
const members = [
  { userId: 'u1', name: 'Mia Member', role: 'member' },
  { userId: 'u2', name: 'Olav Owner', role: 'owner' },
]
const list = (over: Partial<Parameters<typeof OrganizerList>[0]> = {}) =>
  render(
    <OrganizerList
      source="identity"
      organizers={organizers}
      members={members}
      orgId="org/1"
      {...over}
    />,
  )

describe('organizers on the settings page (#2101)', () => {
  it('a Sanity org keeps both editors and its own list', () => {
    render(
      <OrganizerActions source="sanity" organizers={[]} currentUserId="sp-1" />,
    )
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Edit organizers',
      'Invite organizer',
    ])
    list({ source: 'sanity', members: null })
    expect(screen.getByText('Sanity Sara')).toBeDefined()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it.each(['identity', 'unknown'] as const)(
    'offers no editor when the source is %s',
    (source) => {
      const { container } = render(
        <OrganizerActions
          source={source}
          organizers={[]}
          currentUserId="sp-1"
        />,
      )
      expect(container.innerHTML).toBe('')
    },
  )

  it('an identity org shows its members, owners first, and links to Kontroll', () => {
    list()
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      ['Olav Ownerowner', 'Mia Membermember'],
    )
    expect(screen.queryByText('Sanity Sara')).toBeNull()
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      'https://my.konf.app/orgs/org%2F1/members',
    )
  })

  it.each([
    ['the members cannot be read', { members: null }],
    ['the source is unknown', { source: 'unknown', members: null }],
  ] as const)('says so when %s, not an empty or Sanity list', (_, over) => {
    list(over)
    expect(screen.getByRole('status').textContent).toMatch(/cannot be shown/)
    expect(screen.queryByText('Sanity Sara')).toBeNull()
  })
})
