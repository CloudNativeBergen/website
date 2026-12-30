/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ErasurePreview } from './ErasurePreview'
import { sharedSpeakerPreview } from './fixtures'

describe('ErasurePreview confirm step', () => {
  it('erases only once the email is typed exactly', () => {
    const onErase = vi.fn()
    render(<ErasurePreview preview={sharedSpeakerPreview} onErase={onErase} />)
    const button = screen.getByRole('button', { name: 'Erase' })
    const input = screen.getByLabelText(/to confirm/)

    fireEvent.change(input, { target: { value: 'ada@example.org' } })
    expect(button).toBeDisabled()

    fireEvent.change(input, { target: { value: 'Ada@Example.com' } })
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(onErase).toHaveBeenCalledWith('Ada@Example.com')
  })

  it('still offers the erase when nothing is found, since a mailing list can hold the address (#2374)', () => {
    const onErase = vi.fn()
    render(
      <ErasurePreview
        preview={{ ...sharedSpeakerPreview, groups: [], nothingFound: true }}
        onErase={onErase}
      />,
    )
    expect(screen.getByText(/can still be on a mailing list/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/to confirm/), {
      target: { value: 'ada@example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Erase' }))
    expect(onErase).toHaveBeenCalledWith('ada@example.com')
  })

  it('offers no erase when the plan is refused', () => {
    render(
      <ErasurePreview
        preview={{ ...sharedSpeakerPreview, refusals: ['sole organizer'] }}
        onErase={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Erase' })).toBeNull()
    expect(screen.getByText('sole organizer')).toBeTruthy()
  })

  it('sends an unfinished speaker to the operator, since the address no longer finds them', () => {
    render(
      <ErasurePreview
        preview={sharedSpeakerPreview}
        onErase={vi.fn()}
        result={{ clean: false, verification: ['Speaker s'], counts: {} }}
      />,
    )
    expect(
      screen.getByText(/send that line to the platform operator/),
    ).toBeTruthy()
    expect(screen.getByRole('heading').textContent).toBe(
      'Verification: NOT CLEAN',
    )
  })

  it('moves the focus to the result, since the Erase button is gone', () => {
    const props = { preview: sharedSpeakerPreview, onErase: vi.fn() }
    const { rerender } = render(<ErasurePreview {...props} />)
    screen.getByLabelText(/to confirm/).focus()

    rerender(
      <ErasurePreview
        {...props}
        result={{ clean: false, verification: ['Speaker s'], counts: {} }}
      />,
    )
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Verification: NOT CLEAN' }),
    )
  })
})
