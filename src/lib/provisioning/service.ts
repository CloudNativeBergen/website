import { createHash } from 'crypto'
import { importSPKI, jwtVerify, type JWTHeaderParameters } from 'jose'

/**
 * The gateway's `createOrganization` (RunKonf/kontroll#79) reaches the site's
 * tenant-creation transaction through tenant-directory, which signs a
 * 60-second EdDSA assertion over the exact request body. The site keeps the
 * Sanity write; no shared bearer secret crosses the gateway. Mirror of the
 * site->gateway `x-konf-service` assertion (api/src/site-identity.ts).
 */
export const SERVICE_ASSERTION_HEADER = 'x-konf-service'

/** Who signed an assertion, and which site route it is meant for. */
export interface ServiceCaller {
  issuer: string
  audience: string
}
/** `/api/provisioning/service/*`, keys in `TENANT_DIRECTORY_PUBLIC_KEYS`. */
export const TENANT_DIRECTORY_CALLER: ServiceCaller = {
  issuer: 'konf-tenant-directory',
  audience: 'konf-site-provisioning',
}
/** `/api/cfp/service/proposal-effects`, keys in `CFP_PUBLIC_KEYS`. */
export const CFP_CALLER: ServiceCaller = {
  issuer: 'konf-cfp',
  audience: 'konf-site-effects',
}

const MAX_SECONDS = 60

export const bodyHash = (body: string) =>
  createHash('sha256').update(body).digest('base64url')

/**
 * The acting user or speaker id (`sub`) the assertion carries, or null when it
 * is absent, unconfigured, forged, stale, signed over a different body, or not
 * from `caller`. `publicKeys` is that caller's own environment variable: JSON
 * `{ "<kid>": "<SPKI PEM>" }`.
 *
 * No jti store: the assertion is bound to the body, so a replay within 60 s is
 * the same request. Each route must make repeating a request harmless:
 * provisioning by its idempotency key, proposal effects by fixed message ids,
 * which refuse a repeat within 10 minutes, and by a fixed push tag, which makes
 * the device replace the first notification.
 */
export async function verifyServiceAssertion(
  token: string | null,
  publicKeys: string | undefined,
  body: string,
  caller: ServiceCaller,
): Promise<string | null> {
  if (!token || !publicKeys) return null
  try {
    const keys = JSON.parse(publicKeys) as Record<string, string>
    const { payload } = await jwtVerify(
      token,
      async (header: JWTHeaderParameters) => {
        const pem = header.kid ? keys[header.kid] : undefined
        if (!pem) throw new Error('unknown kid')
        return importSPKI(pem, 'EdDSA')
      },
      {
        issuer: caller.issuer,
        audience: caller.audience,
        algorithms: ['EdDSA'],
        requiredClaims: ['exp', 'iat', 'sub', 'bh'],
        maxTokenAge: MAX_SECONDS,
        clockTolerance: 5,
      },
    )
    if (payload.exp! - payload.iat! > MAX_SECONDS) return null
    if (payload.bh !== bodyHash(body)) return null
    return payload.sub || null
  } catch {
    return null
  }
}
