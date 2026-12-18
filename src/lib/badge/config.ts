import type { Conference } from '@/lib/conference/types'
import { createPrivateKey, createPublicKey } from 'crypto'
import { resolveConferenceContact } from '@/lib/email/from'
import { ed25519VerificationMethodUrl } from '@/lib/badge/verification-method'

/**
 * Signing configuration for OpenBadges credentials
 *
 * @see https://www.imsglobal.org/spec/ob/v3p0/impl/#proof-formats
 */
export interface SigningConfiguration {
  /** RSA private key in PEM format (PKCS#8) */
  privateKey: string
  /** RSA public key in PEM format */
  publicKey: string
  /** Signing algorithm - must be RS256 for 1EdTech validator compliance */
  algorithm: 'RS256' | 'EdDSA'
  /**
   * Verification method URL (kid) - must be a dereferenceable HTTP URL
   * pointing to a JWK endpoint, not a fragment identifier
   *
   * @example "https://cloudnativedays.no/api/badge/keys/key-1"
   * @see https://www.imsglobal.org/spec/ob/v3p0/impl/#external-proof-jwt-proof
   */
  verificationMethod: string
  /**
   * Ed25519 seed (32 bytes as 64 hex characters) for embedded Data Integrity
   * Proofs (eddsa-rdfc-2022). Generate with:
   * `pnpm tsx scripts/generate-badge-ed25519-key.ts`
   */
  ed25519Seed: string
  /**
   * Verification method URL for embedded Data Integrity Proofs — must be a
   * dereferenceable HTTP URL that returns the bare Multikey document, NOT an
   * issuer-profile fragment. The 1EdTech EmbeddedProofProbe dereferences this
   * URL and reads `controller`/`publicKeyMultibase` off the response root; a
   * fragment URL resolves to the issuer Profile (no top-level `controller`)
   * and NPEs the validator. Mirrors the JWT `verificationMethod` /keys pattern.
   *
   * @example "https://cloudnativedays.no/api/badge/keys/key-ed25519"
   * @see src/lib/badge/verification-method.ts
   */
  embeddedVerificationMethod: string
}

/**
 * Issuer profile configuration
 *
 * @see https://www.imsglobal.org/spec/ob/v3p0/impl/#issuer-profile
 */
export interface IssuerConfiguration {
  /** Issuer profile ID (must be dereferenceable URL) */
  id: string
  /** Organization name */
  name: string
  /** Organization website URL */
  url: string
  /** Contact email address */
  email?: string
  /** Organization description */
  description?: string
  /** Organization logo/image URL */
  imageUrl?: string
}

/**
 * Complete badge configuration for generating OpenBadges 3.0 credentials
 *
 * This configuration object encapsulates all required data for badge generation,
 * making the badge generation functions pure and testable without environment
 * variable dependencies.
 *
 * @see https://www.imsglobal.org/spec/ob/v3p0/
 */
export interface BadgeConfiguration {
  /** Base URL for all generated URLs (e.g., https://cloudnativedays.no) */
  baseUrl: string
  /** Issuer profile configuration */
  issuer: IssuerConfiguration
  /** Signing configuration for JWT credentials */
  signing: SigningConfiguration
}

/**
 * Create badge configuration from environment variables and conference data
 *
 * This factory function isolates all side effects (environment variable access,
 * conference data loading) to enable pure function testing of badge generation.
 *
 * @param conference - Conference data from Sanity CMS
 * @param domain - Domain name for the conference (e.g., "cloudnativedays.no")
 * @returns BadgeConfiguration object for badge generation
 * @throws Error if required environment variables are missing or invalid
 *
 * @example
 * ```typescript
 * const config = await createBadgeConfiguration(conference, 'cloudnativedays.no')
 * const badge = await generateBadgeCredential(params, config)
 * ```
 */
export async function createBadgeConfiguration(
  conference: Conference,
  domain: string,
): Promise<BadgeConfiguration> {
  // TODO(#617, per-org secrets): signing keys stay ENV-ONLY for now. The issuer
  // profile / verification-method URLs are already per-domain, but the signing
  // material threads through this pure config into the credential generator; a
  // per-org key set would also require per-org issuer key endpoints
  // (`/api/badge/keys/*`, `/api/badge/issuer`) to serve the matching public JWK.
  // The resolution seam exists (`resolveTenantSecrets(orgId, 'badge')` → typed
  // BadgeSigningCredentials); wiring is deferred as higher-risk groundwork.
  // Load RSA keys from environment
  const privateKey = process.env.BADGE_ISSUER_RSA_PRIVATE_KEY
  const publicKey = process.env.BADGE_ISSUER_RSA_PUBLIC_KEY
  const rsaOnly = process.env.BADGE_ISSUER_RSA_ONLY === 'true'

  if (!privateKey || !publicKey) {
    throw new Error(
      'Badge issuer RSA keys must be set in environment. ' +
        'Set BADGE_ISSUER_RSA_PRIVATE_KEY and BADGE_ISSUER_RSA_PUBLIC_KEY. ' +
        'See: https://github.com/cloudnativebergen/website/blob/main/docs/OPENBADGES_IMPLEMENTATION.md#key-management',
    )
  }

  // Load Ed25519 seed for embedded Data Integrity Proofs
  const ed25519Seed = process.env.BADGE_ISSUER_ED25519_SEED
  if (!ed25519Seed || !/^[0-9a-fA-F]{64}$/.test(ed25519Seed.trim())) {
    throw new Error(
      'BADGE_ISSUER_ED25519_SEED must be set to a 32-byte hex seed ' +
        '(64 hex characters) for embedded Data Integrity Proof signing. ' +
        'Generate one with: pnpm tsx scripts/generate-badge-ed25519-key.ts ' +
        '(or pnpm generate-badge-ed25519-key). ' +
        'See: https://github.com/cloudnativebergen/website/blob/main/docs/OPENBADGES_IMPLEMENTATION.md#key-management',
    )
  }

  // Validate that keys are RSA format (PEM with BEGIN/END markers)
  const isRSA =
    privateKey.includes('BEGIN') &&
    privateKey.includes('PRIVATE KEY') &&
    publicKey.includes('BEGIN') &&
    publicKey.includes('PUBLIC KEY')

  if (rsaOnly && !isRSA) {
    throw new Error(
      'BADGE_ISSUER_RSA_ONLY is enabled but RSA keys are not provided. ' +
        'Ensure keys are in PEM format (BEGIN RSA PRIVATE KEY / BEGIN PUBLIC KEY). ' +
        'See: https://github.com/cloudnativebergen/website/blob/main/docs/OPENBADGES_IMPLEMENTATION.md#rs256-requirement',
    )
  }

  // Validate RSA public key can be parsed and matches the private key
  try {
    const pubJwk = createPublicKey(publicKey).export({ format: 'jwk' })
    const derivedJwk = createPublicKey(createPrivateKey(privateKey)).export({
      format: 'jwk',
    })
    if (pubJwk.n !== derivedJwk.n || pubJwk.e !== derivedJwk.e) {
      throw new Error(
        'BADGE_ISSUER_RSA_PUBLIC_KEY does not match BADGE_ISSUER_RSA_PRIVATE_KEY',
      )
    }
  } catch (error) {
    throw new Error(
      `Invalid RSA keypair: ${error instanceof Error ? error.message : String(error)}. ` +
        'Ensure BADGE_ISSUER_RSA_PUBLIC_KEY is a valid PEM-encoded RSA public key matching BADGE_ISSUER_RSA_PRIVATE_KEY. ' +
        'See: https://github.com/cloudnativebergen/website/blob/main/docs/OPENBADGES_IMPLEMENTATION.md#key-generation',
    )
  }

  // Normalize base URL (ensure https:// protocol)
  const baseUrl = domain.startsWith('http') ? domain : `https://${domain}`

  // Build issuer configuration
  const issuerEmail = resolveConferenceContact(conference)

  // This description is baked into SIGNED credentials, so it must assert
  // nothing beyond the tenant's own data — no subject matter, no invented
  // location. Missing city/country simply drop out of the sentence.
  const issuerLocation = [conference.city, conference.country]
    .filter(Boolean)
    .join(', ')
  const issuerDescription =
    conference.description ||
    `${conference.organizer} hosts ${conference.title}${issuerLocation ? ` in ${issuerLocation}` : ''}.`

  return {
    baseUrl,
    issuer: {
      id: `${baseUrl}/api/badge/issuer`,
      name: conference.organizer,
      url: baseUrl,
      email: issuerEmail,
      description: issuerDescription,
      // The issuer image is the TENANT's own square mark, rendered by the
      // per-host PWA icon route. It used to be `/og/base.png` — a static plate
      // that literally reads "CloudNative Day Bergen" over that event's 2024
      // sponsor wall — embedded in every tenant's signed issuer profile.
      imageUrl: `${baseUrl}/pwa/icon/512`,
    },
    signing: {
      privateKey,
      publicKey,
      algorithm: isRSA ? 'RS256' : 'EdDSA',
      // CRITICAL: Use /keys/ endpoint, not fragment identifier
      // Fragments don't work in HTTP requests (stripped by clients)
      // See: https://github.com/1EdTech/digital-credentials-public-validator/blob/main/inspector-vc/src/main/java/org/oneedtech/inspect/vc/probe/ExternalProofProbe.java#L63
      verificationMethod: `${baseUrl}/api/badge/keys/key-1`,
      ed25519Seed: ed25519Seed.trim(),
      // For embedded proofs, verifiers dereference this URL and expect the bare
      // Multikey key document back (NOT the issuer profile). See ExternalProof
      // note above — the embedded path needs the same dereferenceable endpoint.
      embeddedVerificationMethod: ed25519VerificationMethodUrl(baseUrl),
    },
  }
}

/**
 * Create test configuration using test environment keys
 *
 * This helper function loads keys from .env.test for use in test suites,
 * enabling pure function testing without mocking environment variables.
 *
 * @param overrides - Optional configuration overrides for testing specific scenarios
 * @returns BadgeConfiguration object with test keys
 *
 * @example
 * ```typescript
 * // In tests
 * const config = createTestConfiguration()
 * const badge = await generateBadgeCredential(params, config)
 * expect(badge.credentialJson).toBeDefined()
 * ```
 */
export function createTestConfiguration(
  overrides?: Partial<BadgeConfiguration>,
): BadgeConfiguration {
  const privateKey =
    process.env.BADGE_ISSUER_RSA_PRIVATE_KEY || process.env.TEST_RSA_PRIVATE_KEY
  const publicKey =
    process.env.BADGE_ISSUER_RSA_PUBLIC_KEY || process.env.TEST_RSA_PUBLIC_KEY

  if (!privateKey || !publicKey) {
    throw new Error(
      'Test keys not found. Ensure .env.test defines TEST_RSA_PRIVATE_KEY and TEST_RSA_PUBLIC_KEY, ' +
        'or run tests with BADGE_ISSUER_RSA_PRIVATE_KEY and BADGE_ISSUER_RSA_PUBLIC_KEY set.',
    )
  }

  const ed25519Seed =
    process.env.BADGE_ISSUER_ED25519_SEED || process.env.TEST_ED25519_SEED

  if (!ed25519Seed) {
    throw new Error(
      'Test Ed25519 seed not found. Ensure .env.test defines BADGE_ISSUER_ED25519_SEED, ' +
        'or generate one with: pnpm tsx scripts/generate-badge-ed25519-key.ts',
    )
  }

  const baseUrl = 'https://test.cloudnativedays.no'

  const defaultConfig: BadgeConfiguration = {
    baseUrl,
    issuer: {
      id: `${baseUrl}/api/badge/issuer`,
      name: 'Test Organization',
      url: baseUrl,
      email: 'test@cloudnativedays.no',
      description: 'Test organization for OpenBadges compliance testing',
      imageUrl: `${baseUrl}/og/base.png`,
    },
    signing: {
      privateKey,
      publicKey,
      algorithm: 'RS256',
      verificationMethod: `${baseUrl}/api/badge/keys/key-1`,
      ed25519Seed,
      embeddedVerificationMethod: ed25519VerificationMethodUrl(baseUrl),
    },
  }

  return {
    ...defaultConfig,
    ...overrides,
    issuer: {
      ...defaultConfig.issuer,
      ...overrides?.issuer,
    },
    signing: {
      ...defaultConfig.signing,
      ...overrides?.signing,
    },
  }
}
