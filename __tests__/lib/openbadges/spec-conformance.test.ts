import { describe, it, expect } from 'vitest'
import { generateKeyPairSync } from 'crypto'
import { SignJWT, importPKCS8 } from 'jose'
import {
  createCredential,
  validateCredential,
  signCredential,
  verifyCredential,
  signCredentialJWT,
  verifyCredentialJWT,
  bakeBadge,
  extractBadge,
  seedToMultikey,
  ConfigurationError,
  VerificationError,
} from '@/lib/openbadges'
import { generateBadgeSVG } from '@/lib/badge/svg'

const TEST_SEED =
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'

function makeCredential(overrides: Record<string, unknown> = {}) {
  return createCredential({
    credentialId: 'https://example.org/api/badge/badge-1',
    name: 'Speaker Badge',
    validFrom: '2026-06-01T10:00:00Z',
    issuer: {
      id: 'https://example.org/api/badge/issuer',
      name: 'Example Conf',
      url: 'https://example.org',
    },
    subject: {
      id: 'mailto:speaker@example.org',
      type: ['AchievementSubject'],
    },
    achievement: {
      id: 'https://example.org/api/badge/badge-1/achievement',
      name: 'Speaker',
      description: 'Spoke at Example Conf',
      image: {
        id: 'https://example.org/api/badge/badge-1/image',
        type: 'Image',
      },
      criteria: { narrative: 'Gave a talk' },
    },
    ...overrides,
  })
}

describe('OpenBadges 3.0 spec conformance guards', () => {
  describe('Phase 1: crypto & verification guards', () => {
    it('rejects mismatched RSA public/private keypair on JWT sign', async () => {
      const pairA = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const pairB = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })

      await expect(
        signCredentialJWT(makeCredential(), {
          privateKey: pairA.privateKey,
          publicKey: pairB.publicKey,
          verificationMethod: 'https://example.org/api/badge/keys/key-1',
        }),
      ).rejects.toThrow(ConfigurationError)
    })

    it('rejects JWT whose iss/sub/jti/nbf disagree with credential fields', async () => {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const key = await importPKCS8(privateKey, 'RS256')
      const cred = makeCredential()

      const badIssJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://evil.example/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000))
        .sign(key)

      await expect(verifyCredentialJWT(badIssJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )

      const badNbfJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000) - 60)
        .sign(key)

      await expect(verifyCredentialJWT(badNbfJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )
    })

    it('rejects non-base58btc proofValue and untrusted issuer/VM in Data Integrity verify', async () => {
      const { publicKeyMultibase } = await seedToMultikey(TEST_SEED)
      const vm = 'https://example.org/api/badge/keys/key-ed25519'
      const signed = await signCredential(makeCredential(), {
        privateKey: TEST_SEED,
        verificationMethod: vm,
      })

      // Non-z proofValue
      const badProof = structuredClone(signed)
      badProof.proof[0].proofValue = 'u' + badProof.proof[0].proofValue.slice(1)
      const r1 = await verifyCredential(badProof, publicKeyMultibase)
      expect(r1.status).toBe('invalid')

      // Untrusted issuer
      const r2 = await verifyCredential(signed, publicKeyMultibase, {
        trustedIssuerId: 'https://other.example/api/badge/issuer',
        authorizedVerificationMethods: [vm],
      })
      expect(r2.status).toBe('invalid')
    })
  })

  describe('Phase 2: timestamps & schema semantics', () => {
    it('rejects validFrom without timezone and validFrom > validUntil', () => {
      expect(() =>
        makeCredential({ validFrom: '2026-06-01T10:00:00' }),
      ).toThrow(ConfigurationError)
      expect(() =>
        makeCredential({
          validFrom: '2026-06-02T10:00:00Z',
          validUntil: '2026-06-01T10:00:00Z',
        }),
      ).toThrow(ConfigurationError)
    })

    it('rejects wrong @context order and missing subject identifiers', () => {
      const badCtx = makeCredential()
      ;(badCtx as unknown as Record<string, unknown>)['@context'] = [
        'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json',
        'https://www.w3.org/ns/credentials/v2',
      ]
      expect(validateCredential(badCtx).valid).toBe(false)

      const noSubId = makeCredential()
      delete (noSubId.credentialSubject as unknown as Record<string, unknown>)
        .id
      expect(validateCredential(noSubId).valid).toBe(false)
    })
  })

  describe('Phase 4: SVG baking & XML escaping', () => {
    it('re-baking replaces existing credential element and preserves $& sequences', async () => {
      const cred = makeCredential({
        name: "Speaker $& $' Badge",
      })
      const signed = await signCredential(cred, {
        privateKey: TEST_SEED,
        verificationMethod: 'https://example.org/api/badge/keys/key-ed25519',
      })
      const baseSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'
      const bakedOnce = bakeBadge(baseSvg, signed)
      const bakedTwice = bakeBadge(bakedOnce, signed)

      const matches = bakedTwice.match(/<openbadges:credential/g) ?? []
      expect(matches).toHaveLength(1)

      const extracted = extractBadge(bakedTwice)
      expect(typeof extracted).toBe('object')
      expect((extracted as { name?: string }).name).toBe("Speaker $& $' Badge")
    })

    it('extracts self-closing and single-quoted verify attribute', () => {
      const svg =
        "<svg xmlns='http://www.w3.org/2000/svg' xmlns:openbadges='https://purl.imsglobal.org/spec/ob/v3p0/schema/svg'><openbadges:credential verify='eyJhbGciOiJSUzI1NiJ9.eyJpZCI6IjEifQ.sig'/></svg>"
      expect(extractBadge(svg)).toBe('eyJhbGciOiJSUzI1NiJ9.eyJpZCI6IjEifQ.sig')
    })

    it('XML-escapes conference title and date in generated SVG', () => {
      const svg = generateBadgeSVG({
        conferenceTitle: 'Cloud & Native <Days>',
        conferenceYear: '2026',
        conferenceDate: 'June 1 & 2, 2026',
        badgeType: 'speaker',
      })
      expect(svg).toContain('CLOUD &amp; NATIVE &lt;DAYS&gt;')
      expect(svg).toContain('JUNE 1 &amp; 2, 2026')
    })
  })
})
