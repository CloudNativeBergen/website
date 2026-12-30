import { describe, it, expect } from 'vitest'
import {
  maskAddresses,
  canonicalEmail,
  normalizeEmail,
  uniqueEmails,
} from './email'

describe('normalizeEmail — identity canonicalization (#684)', () => {
  it('folds case so two provider casings of one mailbox collapse', () => {
    expect(normalizeEmail('Hans@Example.com')).toBe('hans@example.com')
    expect(normalizeEmail('HANS@EXAMPLE.COM')).toBe(
      normalizeEmail('hans@example.com'),
    )
  })

  it('strips surrounding whitespace', () => {
    expect(normalizeEmail('  hans@example.com\n')).toBe('hans@example.com')
    expect(normalizeEmail('\thans@example.com ')).toBe(
      normalizeEmail('hans@example.com'),
    )
  })

  it('applies NFKC so compatibility codepoints canonicalize', () => {
    // Fullwidth latin small letters + U+FF20 FULLWIDTH COMMERCIAL AT.
    const fullwidth = 'ｈａｎｓ＠ex.com'
    expect(normalizeEmail(fullwidth)).toBe('hans@ex.com')
    // U+FB00 LATIN SMALL LIGATURE FF folds to "ff".
    expect(normalizeEmail('oﬀice@ex.com')).toBe('office@ex.com')
  })

  it('is idempotent', () => {
    const once = normalizeEmail('  Hans@Example.com ')
    expect(normalizeEmail(once)).toBe(once)
  })

  it('keeps genuinely different addresses different', () => {
    expect(normalizeEmail('hans@example.com')).not.toBe(
      normalizeEmail('hans@example.org'),
    )
    expect(normalizeEmail('hans@example.com')).not.toBe(
      normalizeEmail('hans.k@example.com'),
    )
    expect(normalizeEmail('hans+cfp@example.com')).not.toBe(
      normalizeEmail('hans@example.com'),
    )
  })

  it('maps absent values to the empty string', () => {
    expect(normalizeEmail(undefined)).toBe('')
    expect(normalizeEmail(null)).toBe('')
    expect(normalizeEmail('   ')).toBe('')
  })
})

describe('canonicalEmail — storage/recipient form (#684)', () => {
  it('folds case and trims, like normalizeEmail', () => {
    expect(canonicalEmail('  Hans@Example.COM ')).toBe('hans@example.com')
  })

  it('does NOT apply NFKC — a stored address is a real mailbox', () => {
    // The whole point of the split: NFKC would rewrite the local part and could
    // send an invitation bearer token to a different mailbox.
    expect(canonicalEmail('oﬀice@ex.com')).toBe('oﬀice@ex.com')
    expect(canonicalEmail('oﬀice@ex.com')).not.toBe(
      normalizeEmail('oﬀice@ex.com'),
    )
  })

  it('agrees with normalizeEmail for the ASCII addresses providers issue', () => {
    for (const address of [
      'Hans@Example.com',
      '  HANS@example.COM  ',
      'hans+cfp@example.co.uk',
    ]) {
      expect(canonicalEmail(address)).toBe(normalizeEmail(address))
    }
  })

  it('maps absent values to the empty string', () => {
    expect(canonicalEmail(undefined)).toBe('')
    expect(canonicalEmail(null)).toBe('')
  })
})

describe('uniqueEmails', () => {
  it('dedupes across casing and whitespace, preserving first-seen order', () => {
    expect(
      uniqueEmails([
        ' Hans@Example.com ',
        'hans@example.com',
        'other@example.com',
        'HANS@EXAMPLE.COM',
      ]),
    ).toEqual(['hans@example.com', 'other@example.com'])
  })

  it('drops empty and absent entries', () => {
    expect(uniqueEmails([null, undefined, '', '  ', 'a@b.com'])).toEqual([
      'a@b.com',
    ])
  })
})

describe('maskAddresses', () => {
  it.each([
    ['to Ada.L+x@Example.co.uk, failed', 'to <address>, failed'],
    ['?$email=%22ada%2Bx%40example.com%22&a=1', '?$email=%<address>%22&a=1'],
    ['["ada@a.no","bob@b.no"]', '["<address>","<address>"]'],
    ['bj%C3%B8rn%40example.com', '<address>'],
    // What an operator needs from the line stays.
    ['*[lower(@) == $email] talk-1', '*[lower(@) == $email] talk-1'],
    ['.pnpm/@sanity+client@7.1.0/x.js:1', '.pnpm/@sanity+client@7.1.0/x.js:1'],
  ])('%s', (text, masked) => {
    expect(maskAddresses(text)).toBe(masked)
  })
})
