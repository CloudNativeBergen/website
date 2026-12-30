/**
 * Email normalization helpers shared by the speaker identity code paths.
 *
 * All email comparisons and the `knownEmails` match-set MUST use the normalized
 * form so that account matching is case/whitespace-insensitive (#684).
 *
 * WHY THIS EXISTS: OAuth providers do not agree on the casing they hand back for
 * the same mailbox. GitHub returning `Hans@Example.com` and LinkedIn returning
 * `hans@example.com` must resolve to ONE speaker; under raw `===` / GROQ `==`
 * they miss each other and a *second* speaker document is created for the same
 * person. The local-part is technically case-sensitive per RFC 5321, but every
 * mailbox provider in practice treats it case-insensitively, so case-folding is
 * the correct behaviour for identity matching.
 */

/**
 * Normalize an email for comparison and storage: NFKC + trimmed + lowercased.
 *
 * Order matters:
 *  1. `NFKC` first — compatibility-folds fullwidth / ligature / compatibility
 *     codepoints (including compatibility spaces) to their canonical form, so
 *     visually identical addresses share one representation. This is the same
 *     normalization the ecosystem adopted after the unnormalized-identity CVE
 *     class (Logto CVE-2026-15611 / -15617, the next-auth beta.32 fix).
 *  2. `trim` second — so compatibility spaces folded by NFKC are stripped too.
 *  3. `toLowerCase` last — locale-independent Unicode default case mapping.
 *
 * NFKC folding only ever *widens* what matches. That is safe here because the
 * identity path matches exclusively on provider-VERIFIED emails (see
 * `computeVerifiedEmails` in `./sanity`): exploiting the widening would require
 * a provider to verify a non-ASCII mailbox that NFKC-folds onto a victim's
 * address, and the supported providers (GitHub, LinkedIn) only ever assert
 * ASCII-representable addresses.
 *
 * ⚠️ ANY NEW PATH THAT FEEDS USER-TYPED INPUT INTO THIS FUNCTION AND THEN INTO
 * THE MATCH-SET MUST RE-ESTABLISH THAT PREMISE. Email sign-in is the first such
 * path (`src/lib/auth/email-link/request.ts`), and it does so by refusing any
 * address whose {@link normalizeEmail} form differs from its
 * {@link canonicalEmail} form — otherwise the address PROVEN by delivery and the
 * address written into `knownEmails` would be different strings
 * (`oﬃce@x.com` is delivered, `office@x.com` is verified).
 */
export function normalizeEmail(email?: string | null): string {
  return (email ?? '').normalize('NFKC').trim().toLowerCase()
}

/**
 * Canonical form for an address that will be STORED and later DELIVERED to:
 * trim + lowercase, deliberately WITHOUT NFKC.
 *
 * Lowercasing is safe to deliver to — domains are case-insensitive by RFC 1035
 * and no mailbox provider distinguishes local-part case (that premise is the
 * whole point of this module). NFKC is NOT: compatibility folding rewrites the
 * bytes of the local part (`oﬀice@ex.com` -> `office@ex.com`), and nothing
 * guarantees the folded address reaches the same mailbox. Applying it to a
 * stored recipient could route a co-speaker invitation — which carries a bearer
 * token — to a different person.
 *
 * So the two forms have different jobs, and mixing them up is the bug:
 *  - {@link normalizeEmail} — MATCH key. Never deliver to it. Also the form
 *    stored in `knownEmails`, which is a pure match-set and never a recipient.
 *  - {@link canonicalEmail} — STORED recipient (`speaker.email`,
 *    `coSpeakerInvitation.invitedEmail`). Safe to send mail to.
 *
 * Matching still works across the two because every comparison runs both sides
 * through `normalizeEmail`, and NFKC is a no-op for the ASCII addresses real
 * providers issue.
 */
export function canonicalEmail(email?: string | null): string {
  return (email ?? '').trim().toLowerCase()
}

/**
 * Build a deduplicated, normalized list of emails, dropping empty values.
 * Preserves first-seen order.
 */
export function uniqueEmails(emails: (string | null | undefined)[]): string[] {
  const set = new Set<string>()
  for (const email of emails) {
    const normalized = normalizeEmail(email)
    if (normalized) {
      set.add(normalized)
    }
  }
  return [...set]
}

/**
 * GROQ guard for the display-`email` arm of the login match-set (#807). The
 * display email can be set by an organizer without proof of ownership, so it
 * only counts while the speaker has no verified `knownEmails` yet: the invited,
 * never-signed-in placeholder. Once anyone has signed in, only `knownEmails`
 * matches.
 */
export const DISPLAY_EMAIL_MATCHABLE =
  '(!defined(knownEmails) || count(knownEmails) == 0)'

/**
 * Replace everything that looks like an email address, also URL-encoded, for a
 * log line: a failed request can quote its own URL and parameters. The domain
 * must end in a name, so a `package@1.2.3` path in a stack stays readable.
 */
export function maskAddresses(text: string): string {
  return text.replace(
    /(?:[\p{L}\p{N}.!#*+'^_`{|}~-]|%2B|%[89A-F][\dA-F])+(?:@|%40)(?:[\p{L}\p{N}.-]|%[89A-F][\dA-F])*\.(?:\p{L}|%[89A-F][\dA-F])(?:[\p{L}\p{N}.-]|%[89A-F][\dA-F])*/giu,
    '<address>',
  )
}

/**
 * What a log line may say about a failed email provider call: its message can
 * repeat the address or name it was sent.
 */
export function failureCode(error: unknown): {
  status?: number
  code?: string
} {
  const { statusCode, code, name } = ((error instanceof Error && error.cause) ||
    error ||
    {}) as { statusCode?: number | null; code?: string; name?: string }
  return { status: statusCode ?? undefined, code: code ?? name }
}

/** An error for a log line, with its stack and without addresses. */
export function maskedError(error: unknown): string {
  return maskAddresses(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  )
}
