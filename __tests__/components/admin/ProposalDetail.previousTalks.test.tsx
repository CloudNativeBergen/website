/**
 * @vitest-environment jsdom
 */
import { render, screen } from '@testing-library/react'
import { ProposalDetail } from '@/components/admin/ProposalDetail'
import type { OrganizerProposalDetail } from '@/lib/proposal/organizer'

vi.mock('@/components/proposal/ProposalAttachmentsPanel', () => ({
  ProposalAttachmentsPanel: () => null,
}))

const talk = (_id: string, title: string) => ({
  _id,
  title,
  status: 'accepted',
  _createdAt: '2025-01-01T00:00:00Z',
})

describe('ProposalDetail previous accepted talks', () => {
  it('shows no rating line for a talk without review statistics', () => {
    const proposal = {
      ...talk('p1', 'Open proposal'),
      _updatedAt: '2025-01-01T00:00:00Z',
      description: [],
      speakers: [
        {
          _id: 's1',
          name: 'Speaker',
          previousAcceptedTalks: [
            {
              ...talk('t1', 'Rated talk'),
              reviewCount: 2,
              reviewScores: [{ total: 12 }, { total: 12 }],
            },
            talk('t2', 'Talk without statistics'),
          ],
        },
      ],
    } as unknown as OrganizerProposalDetail

    render(<ProposalDetail proposal={proposal} />)

    const link = (name: string) => screen.getByText(name).closest('a')
    expect(link('Rated talk')).toHaveTextContent('4.0 (2 reviews)')
    expect(link('Talk without statistics')?.textContent).not.toMatch(
      /review|\d\.\d/,
    )
  })
})
