import { importJWK, SignJWT, type JWK } from 'jose'

/**
 * The only hosts a Worker sends a signed assertion to: this website's own
 * deployment. A SITE_URL elsewhere (konf.app is a different, third-party site)
 * is refused, never called.
 */
const SITE_HOSTS = new Set(['auth.konf.app'])

/** The configured SITE_URL, only on an allowlisted https host; else null. */
export function siteUrl(configured: string | undefined): URL | null {
  const site = configured ? URL.parse(configured) : null
  return site?.protocol === 'https:' && SITE_HOSTS.has(site.hostname)
    ? site
    : null
}

/**
 * A Worker's 60-second assertion over `body`, sent as `x-konf-service`. The
 * site checks it in src/lib/provisioning/service.ts. `jwkJson` is a private
 * Ed25519 JWK with a `kid`. Errors can quote the key: do not log them.
 */
export async function siteAssertion(
  jwkJson: string,
  caller: { issuer: string; audience: string },
  sub: string,
  body: string,
): Promise<string> {
  const jwk = JSON.parse(jwkJson) as JWK
  if (!jwk.kid) throw new Error('the signing key has no kid')
  const bh = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
      ),
    ),
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ bh })
    .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid })
    .setIssuer(caller.issuer)
    .setAudience(caller.audience)
    .setSubject(sub)
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(await importJWK(jwk, 'EdDSA'))
}
