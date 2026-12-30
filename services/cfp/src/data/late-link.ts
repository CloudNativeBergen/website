// The API's half of a late-submission link (#2302). The site mints the link
// (src/lib/proposal/late-submission-token.ts) and puts a second signature in
// its payload, `api`, over the three values checked here. Nothing else in the
// link is trusted, the outer signature included: only the site has its key.

const LABEL = 'konf.late-submission.v2'
const MAX_TOKEN = 1000

const bytes = (b64url: string) =>
  Uint8Array.from(atob(b64url.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  )

/**
 * True only when the link was signed with `key`, has not expired, names
 * `conferenceId` and, if it names an email, one of `emails` is that address.
 * `key` is the text of LATE_SUBMISSION_KEY, used as it is (docs/SECRETS.md).
 */
export async function lateLinkAllows(
  raw: string,
  key: string,
  {
    conferenceId,
    emails,
    now,
  }: { conferenceId: string; emails: string[]; now: number },
): Promise<boolean> {
  if (raw.length > MAX_TOKEN) return false
  let p: Record<string, unknown> | null
  let sig: Uint8Array<ArrayBuffer>
  try {
    p = JSON.parse(new TextDecoder().decode(bytes(raw.split('.')[0])))
    if (typeof p?.api !== 'string') return false
    sig = bytes(p.api)
  } catch {
    return false
  }
  const utf8 = new TextEncoder()
  const signed = await crypto.subtle.verify(
    'HMAC',
    await crypto.subtle.importKey(
      'raw',
      utf8.encode(key),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    ),
    sig,
    utf8.encode(
      `${LABEL}.${JSON.stringify([p.conferenceId, p.exp, p.email ?? null])}`,
    ),
  )
  if (!signed) return false
  if (typeof p.exp !== 'number' || now > p.exp) return false
  if (p.conferenceId !== conferenceId) return false
  return (
    p.email == null || emails.some((e) => e.trim().toLowerCase() === p.email)
  )
}
